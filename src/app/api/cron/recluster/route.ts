import { activeClusters } from "@/lib/clusters";
import { runTenantCronJob } from "@/lib/cron";
import { planMerge, planRename } from "@/lib/llm";
import type { ReclusterPlan, ReportCluster } from "@/lib/llm";
import { getRun } from "@/lib/state";
import { publishSnapshot, readClusters, readNotes, upsertClusters } from "@/lib/store";
import type { Cluster } from "@/lib/types";
import { ensureMigrated } from "../_lib/migrate-once";
import {
  absorbingClusterIds,
  groupNotesByCluster,
  isBackfilling,
  pickSpreadSamples,
  selectRenameCandidates,
} from "./plan";

// migrate() が node:fs に依存するため（ingest/route.ts のコメント参照）。
export const runtime = "nodejs";

/**
 * 統合と改名の2回の LLM 呼び出し（recluster.ts の壁時計予算は 150秒＋90秒）＋ Postgres の読み書き。
 * 統合は全クラスタの一覧を一度に読ませるので、ingest の1チャンクより応答が遅い。
 */
export const maxDuration = 300;

// 1クラスタあたり LLM に渡す代表ノートの件数。多すぎるとプロンプトが肥大化するため、
// 期間全体から少数だけ渡す（pickSpreadSamples 参照）。
const SAMPLE_SIZE = 5;
// 統合には全クラスタを一度に渡すので、名前だけでは見分けられない噂を区別できる程度の短い抜粋にとどめる
const MERGE_SAMPLE_SIZE = 2;
const MERGE_SAMPLE_CHARS = 120;

/** from クラスタに alias_of = into を立てる（元IDは削除せず、notes.cluster_id も書き換えない — src/lib/clusters.ts 参照）。 */
function applyMerge(clusters: readonly Cluster[], merge: ReclusterPlan["merge"]): Cluster[] {
  const into = new Map(merge.flatMap((m) => m.from.map((id) => [id, m.into] as const)));
  return clusters.map((c) => (into.has(c.id) ? { ...c, aliasOf: into.get(c.id) ?? null } : c));
}

/**
 * 改名と、名前を確かめた件数の記録を反映する。description が null の場合はモデルが「変更なし」の意図で
 * 返してきたとみなし、既存の説明を保持する（誤って空文字に落とさないため）。
 */
function applyRename(
  clusters: readonly Cluster[],
  rename: ReclusterPlan["rename"],
  namedCounts: ReadonlyMap<string, number>,
): Cluster[] {
  const byId = new Map(rename.map((r) => [r.id, r]));
  return clusters.map((c) => {
    const r = byId.get(c.id);
    const named = namedCounts.get(c.id);
    if (!r && named === undefined) return c;
    return {
      ...c,
      ...(r ? { name: r.name, description: r.description ?? c.description } : {}),
      ...(named === undefined ? {} : { namedNoteCount: named }),
    };
  });
}

/** Vercel cron は GET で発火するため GET が本体（ingest/route.ts の同じ注記を参照）。 */
export async function GET(req: Request): Promise<Response> {
  return runTenantCronJob("recluster", req, async (cfg) => {
    await ensureMigrated();

    // 遡り分類が終わるまでは統合しない（isBackfilling 参照）。状態には触れず次の時間に持ち越す。
    if (isBackfilling(await getRun(cfg.slug, "ingest"))) {
      return { activeClusters: 0, merged: 0, renamed: 0, renameCandidates: 0, skipped: 1, backfilling: 1 };
    }

    const [original, notes] = await Promise.all([readClusters(cfg.slug), readNotes(cfg.slug)]);
    const active = activeClusters(original);
    const grouped = groupNotesByCluster(original, notes);
    const counts = new Map(active.map((c) => [c.id, grouped.get(c.id)?.length ?? 0]));

    // null は統合の問い合わせが失敗した回。統合はせず、改名だけは進める
    const merge = await planMerge(
      cfg,
      active.map((c) => ({
        clusterId: c.id,
        name: c.name,
        description: c.description,
        noteCount: counts.get(c.id) ?? 0,
        sampleSummaries: pickSpreadSamples(grouped.get(c.id) ?? [], MERGE_SAMPLE_SIZE).map((n) =>
          n.summary.slice(0, MERGE_SAMPLE_CHARS),
        ),
      })),
      absorbingClusterIds(original),
    );
    let clusters = applyMerge(original, merge ?? []);

    const activeAfter = activeClusters(clusters);
    const groupedAfter = groupNotesByCluster(clusters, notes);
    const countsAfter = new Map(activeAfter.map((c) => [c.id, groupedAfter.get(c.id)?.length ?? 0]));
    const candidates = selectRenameCandidates(activeAfter, countsAfter, new Set((merge ?? []).map((m) => m.into)));
    const rename = await planRename(
      cfg,
      candidates.map(
        (c): ReportCluster => ({
          clusterId: c.id,
          name: c.name,
          description: c.description,
          noteCount: countsAfter.get(c.id) ?? 0,
          sampleSummaries: pickSpreadSamples(groupedAfter.get(c.id) ?? [], SAMPLE_SIZE).map((n) => n.summary),
        }),
      ),
    );

    // 名前を確かめた件数を記録する。改名に失敗した回は候補の記録を進めず、次の時間に同じ候補を見直す。
    // 記録の無いクラスタは今の件数を起点にする（そこから増えたら候補になる）
    const namedCounts = new Map<string, number>();
    for (const c of activeAfter) {
      if (c.namedNoteCount === null) namedCounts.set(c.id, countsAfter.get(c.id) ?? 0);
    }
    if (rename !== null) for (const c of candidates) namedCounts.set(c.id, countsAfter.get(c.id) ?? 0);
    clusters = applyRename(clusters, rename ?? [], namedCounts);

    const changed = clusters.filter((c, i) => c !== original[i]);
    await upsertClusters(cfg.slug, changed);
    if ((merge ?? []).length > 0 || (rename ?? []).length > 0) await publishSnapshot(cfg);

    return {
      activeClusters: active.length,
      merged: (merge ?? []).reduce((sum, m) => sum + m.from.length, 0),
      renamed: rename?.length ?? 0,
      renameCandidates: candidates.length,
      skipped: (merge === null ? 1 : 0) + (rename === null ? 1 : 0),
      backfilling: 0,
    };
  });
}

/** 手動実行・デバッグ用。cron 発火は GET 側。 */
export const POST = GET;
