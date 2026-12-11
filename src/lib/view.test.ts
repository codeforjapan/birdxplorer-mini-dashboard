import { describe, expect, it } from "vitest";
import { clusterColor, OTHER_CLUSTER_COLOR, OTHER_CLUSTER_ID } from "./constants";
import type { Cluster, CrossPost, Note, Topic } from "./types";
import { buildTopicDisplay, crossChartAxis, showOtherTab, toViewNotes } from "./view";

function post(publishedAt: number): CrossPost {
  return {
    insightId: String(publishedAt),
    platform: "youtube",
    url: "https://example.com",
    stance: null,
    urgency: "NONE",
    claimType: "other",
    officialRelationship: "",
    officialUrl: null,
    claimSummary: "",
    publishedAt,
  };
}

describe("crossChartAxis", () => {
  it("1日ビンは JST の 00:00 に揃える", () => {
    // JST 09/13 08:00 は UTC では 09/12 23:00。UTC で丸めると前日 09:00 JST 始まりになる
    const axis = crossChartAxis(
      [post(Date.parse("2026-09-13T08:00:00+09:00")), post(Date.parse("2026-09-14T23:00:00+09:00"))],
      1440,
    );
    expect(axis).toEqual({
      startAt: Date.parse("2026-09-13T00:00:00+09:00"),
      binCount: 2,
      binMs: 24 * 60 * 60 * 1000,
    });
  });

  it("30分ビンは従来どおり30分境界に揃える", () => {
    const axis = crossChartAxis([post(Date.parse("2026-07-28T16:27:00+09:00"))], 30);
    expect(axis?.startAt).toBe(Date.parse("2026-07-28T16:00:00+09:00"));
    expect(axis?.binCount).toBe(1);
  });
});

const cluster = (id: string, topicId: string | null, aliasOf: string | null = null): Cluster => ({
  id,
  name: `名前${id}`,
  description: "",
  colorIndex: 0,
  createdAt: 0,
  aliasOf,
  namedNoteCount: null,
  topicId,
});

const topic = (id: string, colorIndex: number, retiredAt: number | null = null): Topic => ({
  id,
  name: `話題${id}`,
  description: "",
  colorIndex,
  createdAt: 0,
  retiredAt,
});

const note = (noteId: string, clusterId: string | null): Note =>
  ({ noteId, clusterId, createdAt: 0, summary: "", postUrl: "", excluded: false }) as Note;

describe("buildTopicDisplay", () => {
  const clusters = [
    cluster("a", "t_002"),
    cluster("b", "t_001"),
    cluster("c", null),
    cluster("d", "t_009"),
    // 吸収済みのクラスタは古い話題を指したまま
    cluster("e", "t_001", "a"),
  ];
  const topics = [topic("t_001", 3), topic("t_002", 0), topic("t_009", 1, 5)];
  const notes = [note("1", "a"), note("2", "e"), note("3", "b"), note("4", "c"), note("5", "d"), note("6", null)];

  it("話題の色は colorIndex から引き、話題順は colorIndex 順、その他は最後", () => {
    const { display } = buildTopicDisplay(notes, clusters, topics);
    expect(display.order.map((t) => [t.id, t.color, t.count])).toEqual([
      ["t_002", clusterColor(0), 2],
      ["t_001", clusterColor(3), 1],
      [OTHER_CLUSTER_ID, OTHER_CLUSTER_COLOR, 2],
    ]);
  });

  it("吸収済みのクラスタは統合先の話題で引き、廃止済み・話題なしはその他にする", () => {
    const { display } = buildTopicDisplay(notes, clusters, topics);
    expect(["a", "e", "b", "c", "d", null].map((id) => display.toDisplayId(id))).toEqual([
      "t_002",
      "t_002",
      "t_001",
      OTHER_CLUSTER_ID,
      OTHER_CLUSTER_ID,
      null,
    ]);
  });

  it("ノートにも同じ話題を付け、未分類は null にする", () => {
    const { topicOf } = buildTopicDisplay(notes, clusters, topics);
    const view = toViewNotes(notes, clusters, false, topicOf);
    expect(view.map((n) => n.topic?.id ?? null)).toEqual([
      "t_002",
      "t_002",
      "t_001",
      OTHER_CLUSTER_ID,
      OTHER_CLUSTER_ID,
      null,
    ]);
    expect(toViewNotes(notes, clusters, false).every((n) => n.topic === null)).toBe(true);
  });

  it("件数0の話題は凡例に出さない", () => {
    const { display } = buildTopicDisplay([note("1", "b")], clusters, topics);
    expect(display.order.map((t) => t.id)).toEqual(["t_001"]);
  });
});

describe("showOtherTab", () => {
  const empty = { posts: [] };

  it("Searchlight の設定があれば、まだ同期前で0件でも出す", () => {
    expect(showOtherTab({ hasSearchlight: true }, empty)).toBe(true);
  });

  it("設定が無くても、取り込んだデータがあれば出す", () => {
    expect(showOtherTab({ hasSearchlight: false }, { posts: [post(0)] })).toBe(true);
  });

  it("設定もデータも無ければ出さない", () => {
    expect(showOtherTab({ hasSearchlight: false }, empty)).toBe(false);
  });

  it("ファイルが読めなかったときは出す", () => {
    expect(showOtherTab({ hasSearchlight: false }, null)).toBe(true);
  });
});
