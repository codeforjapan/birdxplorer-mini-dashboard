import { describe, expect, it } from "vitest";
import type { Topic } from "../types";
import { MAX_TOPICS, sanitizeTopics, type TopicCandidate } from "./topics";

const NOW = 1_000;

const c = (clusterId: string, noteCount: number, topicId: string | null = null): TopicCandidate => ({
  clusterId,
  name: clusterId,
  description: "",
  noteCount,
  topicId,
  sampleSummaries: [],
});

const t = (id: string, colorIndex: number, over: Partial<Topic> = {}): Topic => ({
  id,
  name: `名前${id}`,
  description: `説明${id}`,
  colorIndex,
  createdAt: 0,
  retiredAt: null,
  ...over,
});

const item = (id: string | null, name: string, clusterIds: string[]) => ({
  id,
  name,
  description: `${name}の説明`,
  cluster_ids: clusterIds,
});

function ok(result: ReturnType<typeof sanitizeTopics>) {
  if (result.kind !== "ok") throw new Error(`ok ではない: ${JSON.stringify(result)}`);
  return result.grouping;
}

describe("sanitizeTopics", () => {
  it("初回は新しい話題を作り、ID を連番で、色を空いている小さい順に振る", () => {
    const g = ok(
      sanitizeTopics(
        { topics: [item(null, "大", ["a"]), item(null, "小", ["b"])], other_cluster_ids: ["c"] },
        [c("a", 10), c("b", 5), c("c", 1)],
        [],
        NOW,
      ),
    );
    expect(g.topics.map((x) => [x.id, x.name, x.colorIndex, x.createdAt])).toEqual([
      ["t_001", "大", 0, NOW],
      ["t_002", "小", 1, NOW],
    ]);
    expect(Object.fromEntries(g.assignments)).toEqual({ a: "t_001", b: "t_002", c: null });
    expect(g.created).toBe(2);
  });

  it("前回の話題は ID と色を保ち、新しい話題には空いている色を振る", () => {
    const prev = [t("t_001", 0), t("t_002", 1)];
    const g = ok(
      sanitizeTopics(
        {
          topics: [item("t_002", "名前t_002", ["a"]), item(null, "新", ["b"]), item("t_001", "名前t_001", ["c"])],
          other_cluster_ids: [],
        },
        [c("a", 10), c("b", 8), c("c", 5)],
        prev,
        NOW,
      ),
    );
    const byId = new Map(g.topics.map((x) => [x.id, x]));
    expect(byId.get("t_002")?.colorIndex).toBe(1);
    expect(byId.get("t_001")?.colorIndex).toBe(0);
    expect(byId.get("t_003")?.colorIndex).toBe(2);
    expect(g.created).toBe(1);
  });

  it("廃止済み・実在しない ID は新しい話題として扱い、番号は廃止済みの後から振る", () => {
    const prev = [t("t_001", 0), t("t_005", 1, { retiredAt: 10 })];
    const g = ok(
      sanitizeTopics(
        { topics: [item("t_001", "名前t_001", ["a"]), item("t_005", "復活", ["b"])], other_cluster_ids: [] },
        [c("a", 10), c("b", 10)],
        prev,
        NOW,
      ),
    );
    expect(g.topics.map((x) => x.id)).toEqual(["t_001", "t_006"]);
    expect(g.topics[1].createdAt).toBe(NOW);
  });

  it("実在しないクラスタと2度目のクラスタは読み飛ばす", () => {
    const g = ok(
      sanitizeTopics(
        { topics: [item(null, "一", ["a", "x"]), item(null, "二", ["a", "b"])], other_cluster_ids: [] },
        [c("a", 10), c("b", 10)],
        [],
        NOW,
      ),
    );
    expect(Object.fromEntries(g.assignments)).toEqual({ a: "t_001", b: "t_002" });
  });

  it("どこにも出てこないクラスタは前回の話題に戻し、その他に入れたものはその他にする", () => {
    const prev = [t("t_001", 0)];
    const g = ok(
      sanitizeTopics(
        { topics: [item("t_001", "名前t_001", ["a"])], other_cluster_ids: ["c"] },
        [c("a", 10), c("b", 10, "t_001"), c("c", 10, "t_001"), c("d", 10)],
        prev,
        NOW,
      ),
    );
    expect(Object.fromEntries(g.assignments)).toEqual({ a: "t_001", b: "t_001", c: null, d: null });
  });

  it("話題から消えた前回の話題は廃止する", () => {
    const prev = [t("t_001", 0), t("t_002", 1)];
    const g = ok(
      sanitizeTopics(
        { topics: [item("t_001", "名前t_001", ["a"])], other_cluster_ids: ["b"] },
        [c("a", 10), c("b", 10, "t_002")],
        prev,
        NOW,
      ),
    );
    expect(g.topics.find((x) => x.id === "t_002")?.retiredAt).toBe(NOW);
    expect(g.retired).toBe(1);
    expect(g.assignments.get("b")).toBeNull();
  });

  it("前回の話題があるとき、新しい話題が3個以上なら仕分け全体を捨てる", () => {
    const result = sanitizeTopics(
      {
        topics: [item("t_001", "名前t_001", ["a"]), item(null, "一", ["b"]), item(null, "二", ["c"]), item(null, "三", ["d"])],
        other_cluster_ids: [],
      },
      [c("a", 10), c("b", 10), c("c", 10), c("d", 10)],
      [t("t_001", 0)],
      NOW,
    );
    expect(result.kind).toBe("rejected");
  });

  it("前回の話題があるとき、廃止が3個以上なら仕分け全体を捨てる", () => {
    const prev = [t("t_001", 0), t("t_002", 1), t("t_003", 2), t("t_004", 3)];
    const result = sanitizeTopics(
      { topics: [item("t_001", "名前t_001", ["a"])], other_cluster_ids: [] },
      [c("a", 10)],
      prev,
      NOW,
    );
    expect(result.kind).toBe("rejected");
  });

  it("全体が200件以上なら、2%未満の話題は作らずその他にする", () => {
    const g = ok(
      sanitizeTopics(
        { topics: [item(null, "大", ["a"]), item(null, "小", ["b"])], other_cluster_ids: [] },
        [c("a", 300), c("b", 5)],
        [],
        NOW,
      ),
    );
    expect(g.topics.map((x) => x.name)).toEqual(["大"]);
    expect(g.assignments.get("b")).toBeNull();
  });

  it(`件数の多い順に ${MAX_TOPICS} 個までにする`, () => {
    const n = MAX_TOPICS + 2;
    const clusters = Array.from({ length: n }, (_, i) => c(`c${i}`, 100 - i));
    const g = ok(
      sanitizeTopics(
        { topics: clusters.map((x, i) => item(null, `話題${i}`, [x.clusterId])), other_cluster_ids: [] },
        clusters,
        [],
        NOW,
      ),
    );
    expect(g.topics).toHaveLength(MAX_TOPICS);
    expect(new Set(g.topics.map((x) => x.colorIndex)).size).toBe(MAX_TOPICS);
    expect(g.assignments.get(`c${n - 1}`)).toBeNull();
  });

  it("名前が長すぎる・空の話題は、既存なら名前を変えず、新規なら作らない", () => {
    const long = "あ".repeat(21);
    const g = ok(
      sanitizeTopics(
        { topics: [item("t_001", long, ["a"]), item(null, long, ["b"]), item(null, " ", ["c"])], other_cluster_ids: [] },
        [c("a", 10), c("b", 10), c("c", 10)],
        [t("t_001", 0)],
        NOW,
      ),
    );
    expect(g.topics.map((x) => [x.id, x.name, x.description])).toEqual([["t_001", "名前t_001", "説明t_001"]]);
    expect(g.renamed).toBe(0);
  });

  it("名前が不正で作らなかった新規の話題のクラスタは、前回の話題に戻す", () => {
    const g = ok(
      sanitizeTopics(
        { topics: [item("t_001", "名前t_001", ["a"]), item(null, "あ".repeat(21), ["b"])], other_cluster_ids: [] },
        [c("a", 10), c("b", 10, "t_001")],
        [t("t_001", 0)],
        NOW,
      ),
    );
    expect(g.assignments.get("b")).toBe("t_001");
  });

  it("既存の話題の名前・説明が変わったら改名として数える", () => {
    const g = ok(
      sanitizeTopics(
        { topics: [item("t_001", "新しい名前", ["a"])], other_cluster_ids: [] },
        [c("a", 10)],
        [t("t_001", 0)],
        NOW,
      ),
    );
    expect(g.topics[0]).toMatchObject({ id: "t_001", name: "新しい名前", createdAt: 0 });
    expect(g.renamed).toBe(1);
  });

  it("同じ回に廃止した話題の色を、新しい話題が使う", () => {
    const prev = [t("t_001", 0), t("t_002", 1)];
    const g = ok(
      sanitizeTopics(
        { topics: [item("t_002", "名前t_002", ["a"]), item(null, "新", ["b"])], other_cluster_ids: [] },
        [c("a", 10), c("b", 10, "t_001")],
        prev,
        NOW,
      ),
    );
    expect(g.topics.find((x) => x.name === "新")?.colorIndex).toBe(0);
    expect(g.topics.find((x) => x.id === "t_001")?.retiredAt).toBe(NOW);
  });

  it("前回の話題が下限で落ちたら、言及されなかったクラスタはその他にする", () => {
    const g = ok(
      sanitizeTopics(
        { topics: [item("t_001", "名前t_001", ["a"]), item("t_002", "名前t_002", [])], other_cluster_ids: [] },
        [c("a", 300), c("b", 5, "t_002")],
        [t("t_001", 0), t("t_002", 1)],
        NOW,
      ),
    );
    expect(g.assignments.get("b")).toBeNull();
    expect(g.topics.find((x) => x.id === "t_002")?.retiredAt).toBe(NOW);
  });

  it("前回の話題が無い（初回）なら、新しい話題の数の上限は見ない", () => {
    const result = sanitizeTopics(
      { topics: ["a", "b", "c", "d"].map((id) => item(null, id, [id])), other_cluster_ids: [] },
      ["a", "b", "c", "d"].map((id) => c(id, 10)),
      [t("t_009", 0, { retiredAt: 1 })],
      NOW,
    );
    expect(ok(result).created).toBe(4);
  });

  it("同じ既存 ID が2度出てきたら、2度目は新しい話題にする", () => {
    const g = ok(
      sanitizeTopics(
        { topics: [item("t_001", "名前t_001", ["a"]), item("t_001", "別", ["b"])], other_cluster_ids: [] },
        [c("a", 10), c("b", 10)],
        [t("t_001", 0)],
        NOW,
      ),
    );
    expect(g.topics.map((x) => x.id)).toEqual(["t_001", "t_002"]);
  });
});
