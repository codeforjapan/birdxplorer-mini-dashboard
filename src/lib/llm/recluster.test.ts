import { describe, expect, it } from "vitest";
import { type MergeCandidate, sanitizeMerge, sanitizeRename } from "./recluster";

const c = (clusterId: string, noteCount: number): MergeCandidate => ({
  clusterId,
  name: clusterId,
  description: "",
  noteCount,
  sampleSummaries: [],
});
const none = new Set<string>();

describe("sanitizeMerge", () => {
  it("実在しないID・自己統合・1回の中の連鎖を落とす", () => {
    const clusters = [c("a", 1), c("b", 1), c("c", 1), c("d", 1)];
    const plan = sanitizeMerge(
      [
        { from: ["b", "x"], into: "a" },
        { from: ["c"], into: "b" }, // b は from に使われた
        { from: ["a"], into: "d" }, // a は into に使われた
        { from: ["d"], into: "d" },
      ],
      clusters,
      none,
    );
    expect(plan).toEqual([{ from: ["b"], into: "a" }]);
  });

  it("前回までに他を吸収したクラスタを統合元に含む操作は、操作ごと落とす", () => {
    const clusters = [c("a", 1), c("b", 1), c("c", 1), c("d", 1)];
    const plan = sanitizeMerge(
      [
        { from: ["b", "c"], into: "a" },
        { from: ["c"], into: "d" },
      ],
      clusters,
      new Set(["b"]),
    );
    expect(plan).toEqual([{ from: ["c"], into: "d" }]);
  });

  it("1回の中で連鎖になるIDが混じった操作は、操作ごと落とす", () => {
    const clusters = [c("a", 1), c("b", 1), c("c", 1), c("d", 1)];
    const plan = sanitizeMerge(
      [
        { from: ["b"], into: "a" },
        { from: ["a", "c"], into: "d" },
      ],
      clusters,
      none,
    );
    expect(plan).toEqual([{ from: ["b"], into: "a" }]);
  });

  it("統合後に全体の25%を超える操作は操作ごと落とす", () => {
    // 全体 400 件・上限 100 件
    const clusters = [c("big", 90), c("s1", 10), c("s2", 11), c("rest", 289)];
    expect(sanitizeMerge([{ from: ["s1"], into: "big" }], clusters, none)).toEqual([{ from: ["s1"], into: "big" }]);
    expect(sanitizeMerge([{ from: ["s1", "s2"], into: "big" }], clusters, none)).toEqual([]);
  });

  it("同じ統合先への2つ目の操作は、1つ目を足した件数で上限を判定する", () => {
    const clusters = [c("big", 90), c("s1", 10), c("s2", 11), c("rest", 289)];
    const plan = sanitizeMerge(
      [
        { from: ["s1"], into: "big" },
        { from: ["s2"], into: "big" },
      ],
      clusters,
      none,
    );
    expect(plan).toEqual([{ from: ["s1"], into: "big" }]);
  });

  it("全体が200件未満のうちは占有率を見ない", () => {
    const clusters = [c("a", 100), c("b", 99)];
    expect(sanitizeMerge([{ from: ["b"], into: "a" }], clusters, none)).toEqual([{ from: ["b"], into: "a" }]);
  });
});

describe("sanitizeRename", () => {
  const candidates = [
    { clusterId: "a", name: "旧名", description: "説明" },
    { clusterId: "b", name: "名前", description: "説明" },
  ];

  it("候補外のID・重複・今と同じ名前と説明を落とす", () => {
    const plan = sanitizeRename(
      [
        { id: "a", name: "新名", description: null },
        { id: "a", name: "別名", description: null },
        { id: "b", name: "名前", description: "説明" },
        { id: "b", name: " 名前 ", description: null },
        { id: "x", name: "新名", description: null },
      ],
      candidates,
    );
    expect(plan).toEqual([{ id: "a", name: "新名", description: null }]);
  });

  it("名前の前後の空白は落として保存する", () => {
    expect(sanitizeRename([{ id: "a", name: " 新名 ", description: null }], candidates)).toEqual([
      { id: "a", name: "新名", description: null },
    ]);
  });

  it("名前が同じでも説明が変われば残す", () => {
    expect(sanitizeRename([{ id: "b", name: "名前", description: "新しい説明" }], candidates)).toEqual([
      { id: "b", name: "名前", description: "新しい説明" },
    ]);
  });
});
