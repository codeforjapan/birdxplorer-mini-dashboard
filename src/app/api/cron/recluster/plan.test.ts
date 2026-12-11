import { describe, expect, it } from "vitest";
import type { Cluster, JobRun } from "@/lib/types";
import {
  absorbingClusterIds,
  decideNamedCounts,
  groupNotesByCluster,
  isBackfilling,
  pickSpreadSamples,
  selectRenameCandidates,
} from "./plan";

const ingestRun = (stats: Record<string, number>): JobRun => ({
  job: "ingest",
  startedAt: 0,
  finishedAt: 0,
  ok: true,
  stats,
  error: null,
});

describe("isBackfilling", () => {
  it("直近の ingest が分類を繰り越していれば遡り中とみなす", () => {
    expect(isBackfilling(ingestRun({ deferred: 3164 }))).toBe(true);
  });

  it("繰り越しが無い・記録が無い・stats に deferred が無いときは遡り中としない", () => {
    expect(isBackfilling(ingestRun({ deferred: 0 }))).toBe(false);
    expect(isBackfilling(null)).toBe(false);
    expect(isBackfilling(ingestRun({}))).toBe(false);
  });

  it("直近の ingest が失敗していれば、繰り越しの有無が分からないので遡り中とみなす", () => {
    expect(isBackfilling({ ...ingestRun({}), ok: false, error: "boom" })).toBe(true);
  });
});

describe("pickSpreadSamples", () => {
  const n = (createdAt: number) => ({ createdAt, summary: `s${createdAt}` });

  it("最古と最新を含め、期間全体から等間隔に選ぶ", () => {
    const notes = [9, 0, 5, 1, 8, 2, 7, 3, 6, 4].map(n);
    expect(pickSpreadSamples(notes, 5).map((x) => x.createdAt)).toEqual([0, 2, 5, 7, 9]);
  });

  it("件数以下ならすべてを古い順で返し、元の配列は並べ替えない", () => {
    const notes = [n(3), n(1)];
    expect(pickSpreadSamples(notes, 5).map((x) => x.createdAt)).toEqual([1, 3]);
    expect(notes.map((x) => x.createdAt)).toEqual([3, 1]);
  });

  it("1件だけ選ぶときは最新を返す", () => {
    expect(pickSpreadSamples([n(1), n(3), n(2)], 1).map((x) => x.createdAt)).toEqual([3]);
  });
});

const cluster = (id: string, over: Partial<Cluster> = {}): Cluster => ({
  id,
  name: id,
  description: "",
  colorIndex: 0,
  createdAt: 0,
  aliasOf: null,
  namedNoteCount: null,
  topicId: null,
  ...over,
});

describe("absorbingClusterIds", () => {
  it("吸収されたクラスタの、辿った先の統合先を返す", () => {
    const clusters = [cluster("a"), cluster("b", { aliasOf: "a" }), cluster("c", { aliasOf: "b" }), cluster("d")];
    expect([...absorbingClusterIds(clusters)].sort()).toEqual(["a"]);
  });
});

describe("groupNotesByCluster", () => {
  it("除外されたノートと所属の無いノートを除き、統合先にまとめる", () => {
    const clusters = [cluster("a"), cluster("b", { aliasOf: "a" })];
    const notes = [
      { clusterId: "a", excluded: false },
      { clusterId: "b", excluded: false },
      { clusterId: "b", excluded: true },
      { clusterId: null, excluded: false },
    ];
    const grouped = groupNotesByCluster(clusters, notes);
    expect([...grouped.keys()]).toEqual(["a"]);
    expect(grouped.get("a")).toHaveLength(2);
  });
});

describe("selectRenameCandidates", () => {
  it("今回の統合先と、記録から1.5倍以上に増えたクラスタだけを選ぶ", () => {
    const active = [
      cluster("merged", { namedNoteCount: 100 }),
      cluster("grown", { namedNoteCount: 10 }),
      cluster("flat", { namedNoteCount: 10 }),
      cluster("fresh"),
    ];
    const counts = new Map([
      ["merged", 101],
      ["grown", 15],
      ["flat", 14],
      ["fresh", 50],
    ]);
    expect(selectRenameCandidates(active, counts, new Set(["merged"])).map((c) => c.id)).toEqual(["merged", "grown"]);
  });

  it("件数の多い順に上限まで", () => {
    const active = ["a", "b", "c"].map((id) => cluster(id, { namedNoteCount: 0 }));
    const counts = new Map([
      ["a", 1],
      ["b", 3],
      ["c", 2],
    ]);
    expect(selectRenameCandidates(active, counts, new Set(), 2).map((c) => c.id)).toEqual(["b", "c"]);
  });

  it("件数が変わらなければ、記録が0件でも候補にしない", () => {
    expect(selectRenameCandidates([cluster("a", { namedNoteCount: 0 })], new Map([["a", 0]]), new Set())).toEqual([]);
  });
});

describe("decideNamedCounts", () => {
  const counts = new Map([
    ["reviewed", 30],
    ["mergedMissed", 40],
    ["fresh", 5],
    ["empty", 0],
    ["kept", 12],
  ]);
  const active = [
    cluster("reviewed", { namedNoteCount: 10 }),
    cluster("mergedMissed", { namedNoteCount: 20 }),
    cluster("fresh"),
    cluster("empty"),
    cluster("kept", { namedNoteCount: 10 }),
  ];

  it("見直した候補は今の件数、見直せなかった統合先は 0、記録の無いものは今の件数（0件は除く）", () => {
    const out = decideNamedCounts(active, counts, new Set(["reviewed", "mergedMissed"]), [active[0]]);
    expect(Object.fromEntries(out)).toEqual({ reviewed: 30, mergedMissed: 0, fresh: 5 });
  });

  it("改名が失敗した回（見直し無し）は統合先の記録を 0 にし、次回の候補に残す", () => {
    const out = decideNamedCounts(active, counts, new Set(["reviewed"]), []);
    expect(out.get("reviewed")).toBe(0);
    expect(selectRenameCandidates([cluster("reviewed", { namedNoteCount: 0 })], counts, new Set()).map((c) => c.id)).toEqual([
      "reviewed",
    ]);
  });
});
