import { resolveClusterId } from "@/lib/clusters";
import type { Cluster, JobRun } from "@/lib/types";

/**
 * 直近の ingest が分類を次回へ繰り越していれば、遡り分類の途中とみなす。
 * 遡り中は1時間に数百件ずつ新しいクラスタが増え、それを毎時統合すると（当時。今は6時間ごと）統合先へさらに
 * 統合が連鎖して雪だるま式に膨らむ（2026-10-30 熊本再現試験で 124 本が1本に吸収された）。
 */
export function isBackfilling(lastIngest: JobRun | null): boolean {
  if (lastIngest === null) return false;
  // 失敗した回の stats は空で、繰り越しの有無が分からない。遡りの途中で失敗したときに統合を始めないよう
  // 遡り中とみなす。ノートの書き込み後（publishSnapshot 等）で失敗する回もあり、その間もクラスタは
  // 増えるが統合は止まる。失敗が直れば次の時間に統合が再開する
  if (!lastIngest.ok) return true;
  return (lastIngest.stats.deferred ?? 0) > 0;
}

/**
 * 期間全体から最古と最新を含めて等間隔に limit 件選び、古い順で返す。
 * 直近だけを渡すと、大きなクラスタが最近の少数派の話題で改名される。
 */
export function pickSpreadSamples<T extends { createdAt: number }>(notes: readonly T[], limit: number): T[] {
  const sorted = [...notes].sort((a, b) => a.createdAt - b.createdAt);
  if (sorted.length <= limit) return sorted;
  if (limit === 1) return [sorted[sorted.length - 1]];
  return Array.from({ length: limit }, (_, i) => sorted[Math.round((i * (sorted.length - 1)) / (limit - 1))]);
}

/** 1回の recluster で改名を検討するクラスタの上限。実行のたびに名前が揺れないよう、変化の大きいものから少数だけ見る。 */
export const MAX_RENAME_CANDIDATES = 10;
/** 前回名前を確かめたときからこの倍率以上に増えたクラスタを改名の候補にする。 */
export const RENAME_GROWTH_RATIO = 1.5;

/** 除外されていないノートを、統合を辿った先のクラスタIDごとにまとめる。 */
export function groupNotesByCluster<T extends { clusterId: string | null; excluded: boolean }>(
  clusters: readonly Cluster[],
  notes: readonly T[],
): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const note of notes) {
    if (note.excluded) continue;
    const resolved = resolveClusterId(note.clusterId, clusters);
    if (!resolved) continue;
    const list = grouped.get(resolved);
    if (list) list.push(note);
    else grouped.set(resolved, [note]);
  }
  return grouped;
}

/** 前回までに他のクラスタを吸収したクラスタ。統合元（from）にすると実行をまたいで連鎖する。 */
export function absorbingClusterIds(clusters: readonly Cluster[]): Set<string> {
  const ids = new Set<string>();
  for (const c of clusters) {
    if (c.aliasOf === null) continue;
    const resolved = resolveClusterId(c.id, clusters);
    if (resolved) ids.add(resolved);
  }
  return ids;
}

/**
 * 改名の候補を選ぶ。今回他を吸収したクラスタと、前回名前を確かめたときから大きく増えたクラスタだけを、
 * 件数の多い順に limit 件まで。新しいクラスタは作られたときに名前が付いているので、件数の記録が無いうちは候補にしない。
 */
export function selectRenameCandidates(
  active: readonly Cluster[],
  counts: ReadonlyMap<string, number>,
  mergedInto: ReadonlySet<string>,
  limit: number = MAX_RENAME_CANDIDATES,
): Cluster[] {
  const count = (c: Cluster) => counts.get(c.id) ?? 0;
  return active
    .filter(
      (c) =>
        mergedInto.has(c.id) ||
        (c.namedNoteCount !== null && count(c) > c.namedNoteCount && count(c) >= c.namedNoteCount * RENAME_GROWTH_RATIO),
    )
    .sort((a, b) => count(b) - count(a))
    .slice(0, limit);
}

/**
 * 名前を確かめた件数として記録する値を決める（変えないクラスタは含めない）。
 * - 改名の問い合わせに渡せた候補は今の件数
 * - 今回の統合先で見直せなかったもの（改名の失敗・候補の上限漏れ）は 0。件数が 0 より多い限り次回も候補に残る
 * - 記録の無いクラスタは今の件数を起点にする。0 件のうちは記録しない（1件付いただけで候補になるため）
 */
export function decideNamedCounts(
  active: readonly Cluster[],
  counts: ReadonlyMap<string, number>,
  mergedInto: ReadonlySet<string>,
  reviewed: readonly Cluster[],
): Map<string, number> {
  const reviewedIds = new Set(reviewed.map((c) => c.id));
  const out = new Map<string, number>();
  for (const c of active) {
    const count = counts.get(c.id) ?? 0;
    if (reviewedIds.has(c.id)) out.set(c.id, count);
    else if (mergedInto.has(c.id)) out.set(c.id, 0);
    else if (c.namedNoteCount === null && count > 0) out.set(c.id, count);
  }
  return out;
}
