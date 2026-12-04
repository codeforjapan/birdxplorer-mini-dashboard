import { z } from "zod";
import type { TenantConfig } from "../tenant/types";
import { chatJson } from "./client";
import type { ReclusterPlan, ReportCluster } from "./contract";

/**
 * Stage 3 — 再編成（docs/spec.md §4 Stage 3、6時間ごと）。
 *
 * マージは破壊的「寄り」の操作である（元IDは消さないが aliasOf で吸収され、以後
 * 表示上は統合先に一本化される）。プロンプトは保守的にし、「本当に同じ噂」の場合だけ
 * マージを提案させる。迷ったら現状維持でよい、と明言する。
 *
 * なぜここまで保守性にこだわるか（実際の事故から得た教訓）:
 * 「イスラム教徒に配慮して避難所で豚汁を出すのをやめる」という避難所での宗教配慮を
 * めぐる噂（本来は c_033 相当）が、Stage 3 の判断で「災害時の外国人犯罪に関するデマ」
 * （c_010）に merge されたことがある。両者は「災害時のデマ」「避難所が舞台」
 * 「社会的な噂」という表層的な特徴を共有していたが、噂の中身（誰が何をしたと
 * 主張しているか）はまったく別物だった。結果、無関係な5件のノートに
 * 「外国人犯罪」という不名誉なラベルが貼られ、モニタ自身が誤った印象を
 * 作り出す事態になった。過剰統合（over-merge）は過小分割（fragmentation）より
 * 明確に有害である。分割されたままのクラスタは見た目が煩雑なだけで実害がなく、
 * 次の Stage 3 実行や手動レビューでいつでも直せる（自己修復的）。一方でマージは
 * IDが消えず表示上一本化されるため、間違いに気づくまで公開ページに
 * 誤ったラベルが出続け、かつ気づいた後も手動で alias_of を戻す作業が要る
 * （事実この巻き戻しが本ファイルの外で一度発生した）。この非対称性ゆえ、
 * プロンプトは「本当に同じ噂だと確信できないなら merge しない」を繰り返し明言し、
 * 表層的な類似だけでは統合条件を満たさないことを具体例つきで示す。
 *
 * **プランはここで厳格に検証してから返す**。ここを甘くすると、壊れたプランが
 * そのまま永続状態（KV の clusters:index）に適用され、時系列グラフの色分けが
 * 壊れたり、クラスタが循環参照で解決不能になったりする。壊れ方は「後から気づいて直す」
 * ことが難しい（マージは不可逆に近い）ため、疑わしい個々の操作は落とし、
 * プラン全体は拒否しない（＝安全な部分だけを毎回反映し続ける）方針を取る。
 * プラン全体を reject すると「1件おかしいだけで1時間分の整理が丸ごと無駄になる」という
 * 別の実害があり、個々の操作単位で弾く方が実害が小さいと判断した。
 *
 * 統合と改名は別々に問い合わせる。1回に全クラスタと代表ノートを送っていた頃は、
 * 157本で入力 64K トークン・出力が 65K の上限で切れて毎回失敗した（2026-12-03 熊本試験）。
 * 統合には各クラスタの短い抜粋だけを付け、代表ノートは改名の候補（route.ts が選ぶ少数）にだけ付ける。
 */

export function buildMergeSystemPrompt(cfg: TenantConfig): string {
  return `あなたはXコミュニティノートのクラスタ（噂の種類ごとのグループ）を整理するアシスタントです。

対象は「${cfg.llmContextPhraseCompact}」に関する誤情報クラスタです。各クラスタには id・name・description・
所属ノート数・ノート本文の冒頭の抜粋が渡されます。名前が似ていても、抜粋の中身が別の噂なら統合しないでください。

あなたの仕事は merge（統合）です。内容が実質的に同じ噂を指しているクラスタが複数ある場合、それらを1つに
統合する提案をしてください。
統合は「元のクラスタが消えて別クラスタに吸収される」という重い操作です。
**本当に同じ噂だと確信できる場合だけ**提案してください。同じ噂だと言えるのは、
「誰が」「何をした（またはしなかった）」という主張の中身が一致している場合だけです。
**表層的な類似は統合の根拠になりません。** ${cfg.taxonomy.overMergeCounterExample}似ているが微妙に違う噂（対象が違う、時期が違う、主張の中身が違う等）は
統合しないでください。**判断に迷ったら、統合しないことを選んでください。** クラスタが
分割されたままなのは見た目が煩雑になるだけの見かけ上の問題で、次回以降いつでも直せますが、
誤った統合は無関係なノートに不適切なラベルを貼り付けたまま公開され続けるという実害を生み、
気づかれるまで訂正されません。統合しないことのコストは、誤って統合することのコストより
常に小さいと考えてください。
幅広い話題をひとまとめにしただけのクラスタへ、個別の噂を吸収させないでください。
統合先（into）は、統合される側（from）よりも代表的・説明が的確なクラスタのIDを選んでください。

制約:
- from / into には、渡されたクラスタ一覧に実在する id だけを使ってください。存在しないIDを作らないでください。
- 1つのクラスタを複数の統合先に振り分けたり、統合の連鎖（AをBに統合し、さらにBをCに統合する等）を
  提案しないでください。
- 統合が不要なら空配列で構いません。`;
}

export function buildRenameSystemPrompt(cfg: TenantConfig): string {
  const { taxonomy } = cfg;
  // 中立性ルールは選挙型だけが持つ。null のときは行ごと出さない。
  const neutralityLine = taxonomy.namingNeutralityRule ? `\n${taxonomy.namingNeutralityRule}` : "";
  return `あなたはXコミュニティノートのクラスタ（噂の種類ごとのグループ）の名前を見直すアシスタントです。

対象は「${cfg.llmContextPhraseCompact}」に関する誤情報クラスタです。各クラスタには id・name・description・
所属ノート数・期間全体から選んだノート本文のサンプルが渡されます。いずれも最近ノートが増えたか、
他のクラスタを吸収したクラスタです。

名前が曖昧・トピック名になってしまっている・実態とずれているクラスタがあれば、
より的確な日本語の短い名前と説明に改めてください。良い名前は「どんな噂か」を表すもの
（例:「${taxonomy.clusterNamingGoodExampleSingle}」）で、単なるトピック名（例:「${taxonomy.clusterNamingBadExampleSingle}」）にしないでください。
名前はサンプル全体に当てはまるものにし、一部のサンプルだけに引きずられないでください。${neutralityLine}

制約:
- id には、渡されたクラスタ一覧に実在する id だけを使ってください。
- 今の名前で問題ないクラスタについては何も提案しなくて構いません（空配列で構いません）。`;
}

const MERGE_JSON_SCHEMA = {
  type: "object",
  properties: {
    merge: {
      type: "array",
      items: {
        type: "object",
        properties: {
          from: { type: "array", items: { type: "string" } },
          into: { type: "string" },
        },
        required: ["from", "into"],
        additionalProperties: false,
      },
    },
  },
  required: ["merge"],
  additionalProperties: false,
} as const;

const RENAME_JSON_SCHEMA = {
  type: "object",
  properties: {
    rename: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          description: { type: ["string", "null"] },
        },
        required: ["id", "name", "description"],
        additionalProperties: false,
      },
    },
  },
  required: ["rename"],
  additionalProperties: false,
} as const;

// envelope レベル（配列であること）だけを chatJson の zod 検証で保証し、
// 個々の操作の妥当性（id の実在・循環の有無等）はプラン全体を見ないと判定できないため、
// このファイル側でまとめて検証する。
const MergeEnvelopeSchema = z.object({ merge: z.array(z.unknown()) });
const RenameEnvelopeSchema = z.object({ rename: z.array(z.unknown()) });

const MergeItemSchema = z.object({
  from: z.array(z.string().min(1)),
  into: z.string().min(1),
});

const RenameItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable(),
});

/** 統合の判断に渡す1クラスタぶん。 */
export type MergeCandidate = {
  clusterId: string;
  name: string;
  description: string;
  noteCount: number;
  sampleSummaries: string[];
};

/**
 * 1つのクラスタが全体に占めてよい割合の上限。熊本・沖縄の試験では、幅広い話題のクラスタが
 * 毎時の統合で個別の噂を吸収し続け、57%・97% に膨らんだ（旧本番の熊本も 48%）。
 */
export const MAX_CLUSTER_SHARE = 0.25;
/**
 * 統合だけは分類より上のモデルに任せる。2026-12-04 の熊本・沖縄試験で、OPENROUTER_MODEL の
 * gemini-2.5-flash-lite は名前が少し似ているだけの噂（イオンモール爆発と政党の寄付金流用など）を統合した。
 * このモデルは統合が少ないが、出した7件はすべて同じ噂だった。提供が終わると 404 で統合が止まるだけで、状態は壊れない
 */
export const MERGE_MODEL = "google/gemini-3.8-flash";

/** 全体がこれより少ないうちは占有率を見ない。立ち上げ直後は小さな統合でも上限を超えるため。 */
export const MIN_NOTES_FOR_SHARE_CAP = 200;

/**
 * merge 操作群を検証・フィルタする。
 *
 * 適用する制約:
 *   - すべての id は渡されたクラスタ一覧に実在すること
 *   - into は自分自身の from に含まれないこと（自己マージの禁止）
 *   - 1つの from id は（配列内・配列間を問わず）2度以上使われないこと
 *   - into が別の操作の from として使われている（＝連鎖）ことはないこと。
 *     into 集合と from 集合を互いに素に保つことで、連鎖だけでなく循環も同時に防げる
 *     （A→B→A のような循環は、B が誰かの into であり同時に誰かの from であることを
 *     禁止すれば構造的に発生しえない）。
 *   - 前回までに他を吸収したクラスタ（absorbedIds）は from にしない。上の制約は1回の中の
 *     連鎖しか防げず、沖縄試験では実行をまたいで 134 本が深さ4で1本に連鎖統合された。
 *   - from の上2つの制約に触れる操作は、そのIDだけでなく操作ごと落とす。
 *   - 統合後の into が全体の {@link MAX_CLUSTER_SHARE} を超える操作は、操作ごと落とす。
 *
 * 個々の操作を配列の先頭から順に処理し、既に確定した from/into の集合と衝突する
 * 操作は落とす。モデルの出力順に依存するが、「先に出てきた操作を優先する」という
 * 決定的な規則であり、少なくとも不正な状態（循環・二重統合）を残さないことを保証する。
 */
export function sanitizeMerge(
  rawItems: unknown[],
  clusters: readonly MergeCandidate[],
  absorbedIds: ReadonlySet<string>,
): { from: string[]; into: string }[] {
  const counts = new Map(clusters.map((c) => [c.clusterId, c.noteCount]));
  const total = clusters.reduce((sum, c) => sum + c.noteCount, 0);
  const shareCap = total >= MIN_NOTES_FOR_SHARE_CAP ? total * MAX_CLUSTER_SHARE : Infinity;

  const kept: { from: string[]; into: string }[] = [];
  const claimedFrom = new Set<string>(); // 既にどこかの from として消費済みのID
  const intoTargets = new Set<string>(); // 既にどこかの into として使われているID

  for (const raw of rawItems) {
    const parsed = MergeItemSchema.safeParse(raw);
    if (!parsed.success) continue;
    const { into } = parsed.data;

    if (!counts.has(into)) continue;
    // into が既に他の操作の from として消費されている＝連鎖になるので不採用
    if (claimedFrom.has(into)) continue;

    // 実在しないIDと自分自身は読み飛ばす。連鎖になるIDが1つでも混じった操作は、
    // モデルが関係を取り違えている恐れがあるので操作ごと落とす（過剰統合の側に倒さない）
    const from = [...new Set(parsed.data.from)].filter((id) => counts.has(id) && id !== into);
    if (from.length === 0) continue;
    if (from.some((id) => claimedFrom.has(id) || intoTargets.has(id) || absorbedIds.has(id))) continue;

    const merged = (counts.get(into) ?? 0) + from.reduce((sum, id) => sum + (counts.get(id) ?? 0), 0);
    if (merged > shareCap) continue;

    kept.push({ from, into });
    for (const id of from) claimedFrom.add(id);
    intoTargets.add(into);
    // 同じ into への2つ目の操作が、1つ目を足した件数で上限を判定できるように
    counts.set(into, merged);
  }
  return kept;
}

export function sanitizeRename(
  rawItems: unknown[],
  candidates: readonly { clusterId: string; name: string; description: string }[],
): { id: string; name: string; description: string | null }[] {
  const current = new Map(candidates.map((c) => [c.clusterId, c]));
  const seen = new Set<string>();
  const kept: { id: string; name: string; description: string | null }[] = [];

  for (const raw of rawItems) {
    const parsed = RenameItemSchema.safeParse(raw);
    if (!parsed.success) continue;
    const { id, name, description } = parsed.data;

    if (!current.has(id)) continue;
    if (seen.has(id)) continue; // 同じIDへの改名提案が複数あれば最初のものを優先
    if (!name.trim()) continue;
    // モデルは今の名前をそのまま返してくることがある
    if (name.trim() === current.get(id)?.name && (description === null || description.trim() === current.get(id)?.description)) continue;

    seen.add(id);
    kept.push({ id, name: name.trim(), description: description?.trim() || null });
  }
  return kept;
}

/**
 * 統合の計画を立てる。出力が丸ごと得られなかった場合は null（状態を壊すリスクを避けてこの回は統合しない）。
 * 応答の待ち時間は、ingest のチャンクより大きな一覧を一度に読ませるぶん長く取る。
 */
export async function planMerge(
  cfg: TenantConfig,
  clusters: readonly MergeCandidate[],
  absorbedIds: ReadonlySet<string>,
): Promise<ReclusterPlan["merge"] | null> {
  if (clusters.length < 2) return [];

  const outcome = await chatJson({
    attribution: { githubRepo: cfg.githubRepo, appTitle: cfg.appTitle },
    stage: "recluster:merge",
    systemPrompt: buildMergeSystemPrompt(cfg),
    userPayload: {
      clusters: clusters.map((c) => ({
        id: c.clusterId,
        name: c.name,
        description: c.description,
        note_count: c.noteCount,
        sample_summaries: c.sampleSummaries,
      })),
    },
    jsonSchema: MERGE_JSON_SCHEMA,
    schemaName: "recluster_merge",
    zodSchema: MergeEnvelopeSchema,
    model: MERGE_MODEL,
    temperature: 0,
    timeoutMs: 90_000,
    wallBudgetMs: 150_000,
    // 推論するモデルは推論のトークンもここに数える。熊本 176 本で出力 3,752 だったので余裕を持たせる
    maxTokens: 16_000,
  });
  if (!outcome.ok) return null;

  return sanitizeMerge(outcome.data.merge, clusters, absorbedIds);
}

/** 改名の計画を立てる。candidates は route.ts が件数の上限まで選んだもの。失敗時は null。 */
export async function planRename(
  cfg: TenantConfig,
  candidates: readonly ReportCluster[],
): Promise<ReclusterPlan["rename"] | null> {
  if (candidates.length === 0) return [];

  const outcome = await chatJson({
    attribution: { githubRepo: cfg.githubRepo, appTitle: cfg.appTitle },
    stage: "recluster:rename",
    systemPrompt: buildRenameSystemPrompt(cfg),
    userPayload: {
      clusters: candidates.map((c) => ({
        id: c.clusterId,
        name: c.name,
        description: c.description,
        note_count: c.noteCount,
        sample_summaries: c.sampleSummaries,
      })),
    },
    jsonSchema: RENAME_JSON_SCHEMA,
    schemaName: "recluster_rename",
    zodSchema: RenameEnvelopeSchema,
    temperature: 0,
    timeoutMs: 60_000,
    wallBudgetMs: 90_000,
    maxTokens: 4_000,
  });
  if (!outcome.ok) return null;

  return sanitizeRename(outcome.data.rename, candidates);
}
