import { describe, expect, it } from "vitest";
import { TENANT_PRESETS } from "./presets";
import { isTenantMonitoring, isTenantMonitoringEnded, resolveTenantConfig, toPublicConfig } from "./resolve";
import type { TenantRecord, TenantSettings } from "./types";

const S: TenantSettings = {
  slug: "test",
  hostLabel: "test",
  siteTitle: "テスト",
  siteDescription: "説明",
  eyebrowLabel: "eyebrow",
  scheduleLabel: "schedule",
  monitorStartAt: Date.parse("2026-08-01T00:00:00+09:00"),
  monitorEndDate: "2026-09-20",
  searchKeywords: ["テスト"],
  llmContextPhrase: "テスト",
  llmContextPhraseCompact: "テスト",
  llmContextPhraseShort: "テスト",
  keyMoments: [],
  keyMomentLabel: "",
  keyMomentValue: "",
  githubRepo: "owner/repo",
  appTitle: "app",
  issuesUrl: "https://example.com/issues",
  officialSourcesIntro: "",
  officialSources: [],
  officialSourcesDisclaimer: "",
  searchlightTopicId: null,
};

describe("resolveTenantConfig", () => {
  it("上書きの無い項目は型の値を使う", () => {
    const cfg = resolveTenantConfig({ slug: "test", type: "disaster", status: "active", settings: S, overrides: {} });
    expect(cfg.taxonomy).toEqual(TENANT_PRESETS.disaster.taxonomy);
    expect(cfg.binMinutes).toBe(30);
    expect(cfg.relevanceMode).toBe("score");
    expect(cfg.relevanceThreshold).toBe(60);
  });
  it("選挙型は二値判定・1440分ビン・中立性ルールあり", () => {
    const cfg = resolveTenantConfig({ slug: "test", type: "election", status: "active", settings: S, overrides: {} });
    expect(cfg.relevanceMode).toBe("binary");
    expect(cfg.binMinutes).toBe(1440);
    expect(cfg.taxonomy.namingNeutralityRule).not.toBeNull();
  });
  it("taxonomy の上書きは項目単位でマージする", () => {
    const cfg = resolveTenantConfig({
      slug: "test",
      type: "disaster",
      status: "active",
      settings: S,
      overrides: { taxonomy: { searchTermExamples: "「X」" } },
    });
    expect(cfg.taxonomy.searchTermExamples).toBe("「X」");
    expect(cfg.taxonomy.relevantExamples).toBe(TENANT_PRESETS.disaster.taxonomy.relevantExamples);
  });
  it("空文字の上書きは無視する（Review Focus 5）", () => {
    const cfg = resolveTenantConfig({
      slug: "test",
      type: "disaster",
      status: "active",
      settings: S,
      overrides: { taxonomy: { relevantExamples: "  " } },
    });
    expect(cfg.taxonomy.relevantExamples).toBe(TENANT_PRESETS.disaster.taxonomy.relevantExamples);
  });
});

describe("resolveTenantConfig の分類版", () => {
  const version = (overrides: TenantRecord["overrides"], type: TenantRecord["type"] = "disaster") =>
    resolveTenantConfig({ slug: "test", type, status: "active", settings: S, overrides }).classifierVersion;

  it("上書きが無い・型の既定と同じ・空文字だけなら型の版のまま", () => {
    const base = TENANT_PRESETS.disaster.classifierVersion;
    expect(version({})).toBe(base);
    expect(version({ relevanceThreshold: 60, relevanceMode: "score" })).toBe(base);
    expect(version({ taxonomy: { relevantExamples: "  " } })).toBe(base);
    expect(version({ binMinutes: 10 })).toBe(base);
  });

  it("recluster でしか使わない項目を変えても版は変わらない", () => {
    expect(version({ taxonomy: { overMergeCounterExample: "別の反例" } })).toBe(TENANT_PRESETS.disaster.classifierVersion);
    expect(version({ taxonomy: { clusterNamingGoodExampleSingle: "別の例" } })).toBe(
      TENANT_PRESETS.disaster.classifierVersion,
    );
  });

  it("分類を左右する上書きで版が変わり、値ごとに異なり、同じ値なら同じになる", () => {
    const a = version({ relevanceThreshold: 50 });
    expect(a).not.toBe(TENANT_PRESETS.disaster.classifierVersion);
    expect(a.startsWith(`${TENANT_PRESETS.disaster.classifierVersion}+`)).toBe(true);
    expect(version({ relevanceThreshold: 50 })).toBe(a);
    expect(version({ relevanceThreshold: 40 })).not.toBe(a);
    expect(version({ relevanceMode: "binary" })).not.toBe(TENANT_PRESETS.disaster.classifierVersion);
    expect(version({ taxonomy: { searchTermExamples: "「X」" } })).not.toBe(TENANT_PRESETS.disaster.classifierVersion);
  });

  it("二値判定ではしきい値を変えても版は変わらない（判定に使わないため）", () => {
    expect(version({ relevanceThreshold: 10 }, "election")).toBe(TENANT_PRESETS.election.classifierVersion);
  });
});

describe("resolveTenantConfig の slug", () => {
  it("settings.slug ではなく行の slug を使う", () => {
    const cfg = resolveTenantConfig({
      slug: "row-slug",
      type: "disaster",
      status: "active",
      settings: { ...S, slug: "settings-slug" },
      overrides: {},
    });
    expect(cfg.slug).toBe("row-slug");
  });
});

describe("isTenantMonitoringEnded / isTenantMonitoring", () => {
  it("終了日の当日いっぱいは監視中、翌日0時JSTから終了（Review Focus 4）", () => {
    const c = { monitorEndDate: "2026-08-31" };
    expect(isTenantMonitoringEnded(c, Date.parse("2026-08-31T23:59:59+09:00"))).toBe(false);
    expect(isTenantMonitoringEnded(c, Date.parse("2026-09-01T00:00:00+09:00"))).toBe(true);
  });
  it("draft と ended は監視中ではない。開始前も監視中ではない", () => {
    const base = { monitorStartAt: Date.parse("2026-08-01T00:00:00+09:00"), monitorEndDate: "2026-09-20" };
    const now = Date.parse("2026-08-10T00:00:00+09:00");
    expect(isTenantMonitoring({ ...base, status: "active" }, now)).toBe(true);
    expect(isTenantMonitoring({ ...base, status: "draft" }, now)).toBe(false);
    expect(isTenantMonitoring({ ...base, status: "ended" }, now)).toBe(false);
    expect(isTenantMonitoring({ ...base, status: "active" }, Date.parse("2026-07-31T00:00:00+09:00"))).toBe(false);
  });
});

describe("toPublicConfig", () => {
  it("toPublicConfig は taxonomy・searchlightTopicId・githubRepo を含めない", () => {
    const pub = toPublicConfig(
      resolveTenantConfig({
        slug: "test",
        type: "election",
        status: "active",
        settings: { ...S, searchlightTopicId: "t1" },
        overrides: {},
      }),
    );
    expect(pub).not.toHaveProperty("taxonomy");
    expect(pub).not.toHaveProperty("searchlightTopicId");
    expect(pub).not.toHaveProperty("githubRepo");
    expect(pub.hasSearchlight).toBe(true);
  });
});
