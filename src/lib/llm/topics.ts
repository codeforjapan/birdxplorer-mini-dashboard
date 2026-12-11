import { z } from "zod";
import { MAX_DISTINCT_CLUSTERS } from "../constants";
import type { TenantConfig } from "../tenant/types";
import type { Topic } from "../types";
import { chatJson } from "./client";
import { MERGE_MODEL } from "./recluster";

/**
 * Stage 3b — 話題の仕分け（docs/spec.md §4 Stage 3b、6時間ごと）。
 *
 * クラスタは誤情報の型や個別の噂の単位で細かく分かれ、熊本試験では165本になった。上位8本＋その他の
 * 凡例ではその他が43〜53%を占め、何が起きていたのか読めない。そこでクラスタの上に最大8個の話題を
 * かぶせ、凡例と時系列グラフの色は話題単位で描く。
 *
 * 統合と違い、ノートとクラスタのラベルは書き換えない。誤った仕分けは次の回で直せるので、統合ほど
 * 保守的にはしない。ただし毎回仕分け直すと名前と色が揺れて履歴が読めなくなるため、前回の話題を渡して
 * ID を使い続けさせ、1回に作る・廃止する話題の数をコードで制限する。
 */

/** 生きている話題の上限。パレットの色数（凡例で見分けられる数）に揃える。 */
export const MAX_TOPICS = MAX_DISTINCT_CLUSTERS;
/** 1回に新しく作ってよい・廃止してよい話題の数。超えたら仕分け全体を捨てて前回のままにする。 */
export const MAX_TOPIC_CHANGES_PER_RUN = 2;
/** これより小さい話題は作らない（その他で足りる）。全体が少ないうちは見ない。 */
export const MIN_TOPIC_SHARE = 0.02;
export const MIN_NOTES_FOR_TOPIC_SHARE = 200;
/** 話題名の上限。凡例のチップとノートのバッジに「話題 › クラスタ」で並べるので長いと崩れる。 */
export const MAX_TOPIC_NAME_CHARS = 20;

export function buildTopicSystemPrompt(cfg: TenantConfig): string {
  return `あなたはXコミュニティノートのダッシュボードを編集するアシスタントです。

対象は「${cfg.llmContextPhraseCompact}」に関する誤情報クラスタです。各クラスタには id・name・description・件数・
今入っている話題（current_topic_id）・ノート本文の抜粋が渡されます。前回の話題一覧（previous_topics）も渡されます。

読み手が一目で全体像をつかめるよう、クラスタを最大${MAX_TOPICS}個の「話題」に仕分けてください。
- 話題は、読み手が知りたい単位にしてください。大きな具体的な出来事・噂（特定の施設の事故、特定の噂など）は、
  件数が十分あればそれだけで1つの話題にします。それ以外は、性質の近い噂をまとめた話題にします。
- **前回の話題はできるだけそのまま使ってください。** 中身が同じ話題には前回の id を付け、名前と説明も前回のままにします。
  名前を変えるのは、中身が明らかに変わって前回の名前が合わなくなったときだけです。新しい話題は id を null にします。
- 話題の名前は日本語で、${MAX_TOPIC_NAME_CHARS}文字以内（できれば12文字程度）。何の話題か一読で分かるものにしてください。説明は1文。
- 全体の${Math.round(MIN_TOPIC_SHARE * 100)}%に満たない小さな話題は作らず、そのクラスタは other_cluster_ids に入れてください。
- どの話題にも当てはまらない少数のクラスタも other_cluster_ids に入れてください。ただし、件数の大きいクラスタはできるだけ話題に入れます。
- 1つのクラスタは1つの話題にだけ入れ、渡されたすべての id を、どれかの話題の cluster_ids か other_cluster_ids に入れてください。`;
}

const TOPIC_JSON_SCHEMA = {
  type: "object",
  properties: {
    topics: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: ["string", "null"] },
          name: { type: "string" },
          description: { type: "string" },
          cluster_ids: { type: "array", items: { type: "string" } },
        },
        required: ["id", "name", "description", "cluster_ids"],
        additionalProperties: false,
      },
    },
    other_cluster_ids: { type: "array", items: { type: "string" } },
  },
  required: ["topics", "other_cluster_ids"],
  additionalProperties: false,
} as const;

// recluster.ts と同じく、envelope だけを chatJson で保証し、個々の話題はプラン全体を見て検証する
const TopicEnvelopeSchema = z.object({ topics: z.array(z.unknown()), other_cluster_ids: z.array(z.unknown()) });

const TopicItemSchema = z.object({
  id: z.string().nullable(),
  name: z.string(),
  description: z.string(),
  cluster_ids: z.array(z.string()),
});

/** 仕分けに渡す1クラスタぶん。 */
export type TopicCandidate = {
  clusterId: string;
  name: string;
  description: string;
  noteCount: number;
  /** 今入っている話題。null はその他。 */
  topicId: string | null;
  sampleSummaries: string[];
};

export type TopicGrouping = {
  /** 保存する話題（生きている話題と、今回廃止した話題）。変わっていない話題も含む。 */
  topics: Topic[];
  /** clusterId → topicId（null はその他）。渡したクラスタすべてを含む。 */
  assignments: Map<string, string | null>;
  created: number;
  retired: number;
  renamed: number;
};

export type TopicPlanResult =
  | { kind: "ok"; grouping: TopicGrouping }
  | { kind: "failed" }
  | { kind: "rejected"; reason: string };

function nextTopicNumber(allTopics: readonly Topic[]): number {
  let max = 0;
  for (const t of allTopics) {
    const m = /^t_(\d+)$/.exec(t.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

/**
 * モデルの仕分けを検証し、保存する形に直す。
 *
 *   - 前回の生きている話題の id だけを既存の話題として扱う。それ以外の id（廃止済み・実在しない）は新しい話題にする
 *   - 実在しないクラスタ id・2度目に出てきたクラスタ id は読み飛ばす
 *   - どこにも出てこないクラスタは、前回の話題が残っていればそのまま、なければその他
 *   - 名前が空か長すぎる話題は、既存なら名前を変えず、新規なら作らない
 *   - 全体の {@link MIN_TOPIC_SHARE} 未満の話題と、件数順で {@link MAX_TOPICS} 個を超えた話題は作らない（その他へ）
 *   - 前回の話題があるのに、新しく作る・廃止する話題がそれぞれ {@link MAX_TOPIC_CHANGES_PER_RUN} 個を超えたら、
 *     仕分け全体を捨てる（一部だけ採ると、どの話題が残るかがモデルの出力順で決まり、かえって揺れるため）
 *   - 色は、残った既存の話題はそのまま、新しい話題には空いている番号の小さい順に振る
 */
export function sanitizeTopics(
  raw: { topics: unknown[]; other_cluster_ids: unknown[] },
  clusters: readonly TopicCandidate[],
  allTopics: readonly Topic[],
  now: number,
): TopicPlanResult {
  const counts = new Map(clusters.map((c) => [c.clusterId, c.noteCount]));
  const total = clusters.reduce((sum, c) => sum + c.noteCount, 0);
  const live = new Map(allTopics.filter((t) => t.retiredAt === null).map((t) => [t.id, t]));

  type Draft = { existing: Topic | null; name: string; description: string; clusterIds: string[] };
  const drafts: Draft[] = [];
  const claimed = new Set<string>();
  const usedExisting = new Set<string>();

  for (const item of raw.topics) {
    const parsed = TopicItemSchema.safeParse(item);
    if (!parsed.success) continue;
    const { id, name, description } = parsed.data;
    const existing = id !== null && !usedExisting.has(id) ? (live.get(id) ?? null) : null;
    if (existing) usedExisting.add(existing.id);
    const trimmed = name.trim();
    const nameOk = trimmed.length > 0 && [...trimmed].length <= MAX_TOPIC_NAME_CHARS;
    // 作らない新規の話題のクラスタは言及されなかった扱いにし、前回の話題に戻す
    if (!existing && !nameOk) continue;
    const clusterIds = parsed.data.cluster_ids.filter((cid) => counts.has(cid) && !claimed.has(cid));
    for (const cid of clusterIds) claimed.add(cid);
    drafts.push({
      existing,
      name: nameOk ? trimmed : (existing?.name ?? trimmed),
      description: nameOk ? description.trim() || (existing?.description ?? "") : (existing?.description ?? ""),
      clusterIds,
    });
  }

  for (const cid of raw.other_cluster_ids) if (typeof cid === "string" && counts.has(cid)) claimed.add(cid);
  // 言及されなかったクラスタは前回の話題に戻す（その話題が今回も残る場合だけ。下で判定）
  for (const c of clusters) {
    if (claimed.has(c.clusterId) || c.topicId === null) continue;
    const d = drafts.find((x) => x.existing?.id === c.topicId);
    if (d) d.clusterIds.push(c.clusterId);
  }

  const shareFloor = total >= MIN_NOTES_FOR_TOPIC_SHARE ? total * MIN_TOPIC_SHARE : 0;
  const kept = drafts
    .map((d) => ({ ...d, count: d.clusterIds.reduce((sum, cid) => sum + (counts.get(cid) ?? 0), 0) }))
    .filter((d) => d.count > 0 && d.count >= shareFloor)
    .sort((a, b) => b.count - a.count)
    .slice(0, MAX_TOPICS);

  const keptExisting = new Set(kept.flatMap((d) => (d.existing ? [d.existing.id] : [])));
  const created = kept.filter((d) => !d.existing).length;
  const retiredTopics = [...live.values()].filter((t) => !keptExisting.has(t.id));
  if (live.size > 0 && created > MAX_TOPIC_CHANGES_PER_RUN) {
    return { kind: "rejected", reason: `新しい話題が${created}個（上限${MAX_TOPIC_CHANGES_PER_RUN}）` };
  }
  if (live.size > 0 && retiredTopics.length > MAX_TOPIC_CHANGES_PER_RUN) {
    return { kind: "rejected", reason: `廃止する話題が${retiredTopics.length}個（上限${MAX_TOPIC_CHANGES_PER_RUN}）` };
  }

  const usedColors = new Set(kept.flatMap((d) => (d.existing ? [d.existing.colorIndex] : [])));
  const freeColors = Array.from({ length: MAX_TOPICS }, (_, i) => i).filter((i) => !usedColors.has(i));
  let seq = nextTopicNumber(allTopics);

  const topics: Topic[] = [];
  const assignments = new Map<string, string | null>(clusters.map((c) => [c.clusterId, null]));
  let renamed = 0;
  for (const d of kept) {
    let topic: Topic;
    if (d.existing) {
      topic = { ...d.existing, name: d.name, description: d.description };
      if (topic.name !== d.existing.name || topic.description !== d.existing.description) renamed++;
    } else {
      topic = {
        id: `t_${String(seq++).padStart(3, "0")}`,
        name: d.name,
        description: d.description,
        colorIndex: freeColors.shift() ?? 0,
        createdAt: now,
        retiredAt: null,
      };
    }
    topics.push(topic);
    for (const cid of d.clusterIds) assignments.set(cid, topic.id);
  }
  for (const t of retiredTopics) topics.push({ ...t, retiredAt: now });

  return { kind: "ok", grouping: { topics, assignments, created, retired: retiredTopics.length, renamed } };
}

/** 話題の仕分けを問い合わせる。出力が丸ごと得られなければ failed（前回の仕分けのままにする）。 */
export async function planTopics(
  cfg: TenantConfig,
  clusters: readonly TopicCandidate[],
  allTopics: readonly Topic[],
  now: number = Date.now(),
): Promise<TopicPlanResult> {
  const outcome = await chatJson({
    attribution: { githubRepo: cfg.githubRepo, appTitle: cfg.appTitle },
    stage: "topics",
    systemPrompt: buildTopicSystemPrompt(cfg),
    userPayload: {
      previous_topics: allTopics
        .filter((t) => t.retiredAt === null)
        .map((t) => ({ id: t.id, name: t.name, description: t.description })),
      clusters: clusters.map((c) => ({
        id: c.clusterId,
        name: c.name,
        description: c.description,
        note_count: c.noteCount,
        current_topic_id: c.topicId,
        sample_summaries: c.sampleSummaries,
      })),
    },
    jsonSchema: TOPIC_JSON_SCHEMA,
    schemaName: "topic_grouping",
    zodSchema: TopicEnvelopeSchema,
    // 全クラスタを見渡して大きな括りを作る判断なので、統合と同じ上位モデルに任せる
    model: MERGE_MODEL,
    temperature: 0,
    timeoutMs: 120_000,
    wallBudgetMs: 240_000,
    // 熊本 165 本で全 id を書き出す。推論のトークンもここに数える
    maxTokens: 16_000,
  });
  if (!outcome.ok) return { kind: "failed" };

  return sanitizeTopics(outcome.data, clusters, allTopics, now);
}
