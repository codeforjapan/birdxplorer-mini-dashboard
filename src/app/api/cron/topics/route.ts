import { activeClusters } from "@/lib/clusters";
import { runTenantCronJob } from "@/lib/cron";
import { planTopics, type TopicCandidate } from "@/lib/llm";
import { getRun } from "@/lib/state";
import { publishSnapshot, readClusters, readNotes, readTopics, saveTopicGrouping } from "@/lib/store";
import { ensureMigrated } from "../_lib/migrate-once";
import { groupNotesByCluster, isBackfilling, pickSpreadSamples } from "../recluster/plan";

// migrate() が node:fs に依存するため（ingest/route.ts のコメント参照）。
export const runtime = "nodejs";

/**
 * 全クラスタを一度に読ませる問い合わせ1回（topics.ts の壁時計予算は240秒）＋ Postgres の読み書き。
 * recluster とは別のジョブにしている。recluster は統合と改名で予算の大半を使うため。
 */
export const maxDuration = 300;

// recluster の統合と同じく、名前だけでは見分けられない噂を区別できる程度の短い抜粋にとどめる
const SAMPLE_SIZE = 2;
const SAMPLE_CHARS = 120;

/** Vercel cron は GET で発火するため GET が本体（ingest/route.ts の同じ注記を参照）。 */
export async function GET(req: Request): Promise<Response> {
  return runTenantCronJob("topics", req, async (cfg) => {
    await ensureMigrated();

    const stats = { clusters: 0, topics: 0, created: 0, retired: 0, renamed: 0, moved: 0, failed: 0, rejected: 0, skipped: 0, backfilling: 0 };
    // 古いノートだけで最初の話題を作ると、1回の変化量の上限のせいで偏った構成が残る（recluster と同じ止め方）
    if (isBackfilling(await getRun(cfg.slug, "ingest"))) return { ...stats, skipped: 1, backfilling: 1 };

    const [clusters, notes, allTopics] = await Promise.all([
      readClusters(cfg.slug),
      readNotes(cfg.slug),
      readTopics(cfg.slug),
    ]);
    const grouped = groupNotesByCluster(clusters, notes);
    // 0件のクラスタは画面に出ないので仕分けに渡さない
    const candidates: TopicCandidate[] = activeClusters(clusters)
      .map((c) => ({ c, notes: grouped.get(c.id) ?? [] }))
      .filter(({ notes }) => notes.length > 0)
      .map(({ c, notes }) => ({
        clusterId: c.id,
        name: c.name,
        description: c.description,
        noteCount: notes.length,
        topicId: c.topicId,
        sampleSummaries: pickSpreadSamples(notes, SAMPLE_SIZE).map((n) => n.summary.slice(0, SAMPLE_CHARS)),
      }));
    stats.clusters = candidates.length;
    if (candidates.length === 0) return stats;

    const result = await planTopics(cfg, candidates, allTopics);
    if (result.kind === "failed") return { ...stats, failed: 1 };
    if (result.kind === "rejected") {
      console.warn(`[topics:${cfg.slug}] 仕分けを捨てた: ${result.reason}`);
      return { ...stats, rejected: 1 };
    }

    const { grouping } = result;
    // 渡さなかったクラスタ（吸収済み・0件）が廃止した話題を指したまま残らないようにする
    const retiredIds = new Set(grouping.topics.filter((t) => t.retiredAt !== null).map((t) => t.id));
    const assignments = new Map(grouping.assignments);
    for (const c of clusters) {
      if (!assignments.has(c.id) && c.topicId !== null && retiredIds.has(c.topicId)) assignments.set(c.id, null);
    }
    const before = new Map(clusters.map((c) => [c.id, c.topicId]));
    const moved = [...assignments].filter(([id, topicId]) => before.get(id) !== topicId);

    const changed = grouping.created > 0 || grouping.retired > 0 || grouping.renamed > 0 || moved.length > 0;
    if (changed) {
      await saveTopicGrouping(cfg.slug, grouping.topics, new Map(moved));
      await publishSnapshot(cfg);
    }

    return {
      ...stats,
      topics: grouping.topics.filter((t) => t.retiredAt === null).length,
      created: grouping.created,
      retired: grouping.retired,
      renamed: grouping.renamed,
      moved: moved.length,
    };
  });
}

/** 手動実行・デバッグ用。cron 発火は GET 側。 */
export const POST = GET;
