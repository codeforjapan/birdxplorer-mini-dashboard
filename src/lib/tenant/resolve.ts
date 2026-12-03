import { TENANT_PRESETS } from "./presets";
import type { PublicTenantConfig, Taxonomy, TenantConfig, TenantRecord } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 空文字・空白だけの上書きは「上書きなし」として型の値を残す。
 * 空のまま通すと、判断基準が抜けたプロンプトを LLM に送ってしまうため。
 */
function mergeTaxonomy(base: Taxonomy, override: Partial<Taxonomy> | undefined): Taxonomy {
  if (!override) return base;
  const merged: Taxonomy = { ...base };
  for (const key of Object.keys(base) as (keyof Taxonomy)[]) {
    const value = override[key];
    if (typeof value === "string" && value.trim() !== "") {
      merged[key] = value;
    }
  }
  return merged;
}

/** FNV-1a（32bit）。クライアントでも読まれるので node:crypto は使わない。衝突しても再分類が漏れるだけ */
function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

// recluster でしか使わない項目。変えても既存ノートの分類結果は変わらないので版に混ぜない
const RECLUSTER_ONLY_TAXONOMY: ReadonlySet<keyof Taxonomy> = new Set([
  "overMergeCounterExample",
  "clusterNamingGoodExampleSingle",
  "clusterNamingBadExampleSingle",
]);

/**
 * 分類結果を左右する上書きを版に混ぜる。reclassify は版が現行と違うノートだけを選ぶので、
 * 型の版のままだと事例の基準を変えても対象が0件になる。型の既定と同じ値なら型の版のまま
 * （上書きの無い既存事例のノートを再分類対象にしない）。
 */
function classifierVersionOf(
  preset: (typeof TENANT_PRESETS)[keyof typeof TENANT_PRESETS],
  effective: Pick<TenantConfig, "taxonomy" | "relevanceMode" | "relevanceThreshold">,
): string {
  const key = (c: typeof effective) => {
    const used = Object.entries(c.taxonomy).filter(([k]) => !RECLUSTER_ONLY_TAXONOMY.has(k as keyof Taxonomy));
    return JSON.stringify([used, c.relevanceMode, c.relevanceMode === "score" ? c.relevanceThreshold : null]);
  };
  const current = key(effective);
  return current === key(preset) ? preset.classifierVersion : `${preset.classifierVersion}+${shortHash(current)}`;
}

export function resolveTenantConfig(
  rec: Pick<TenantRecord, "slug" | "type" | "status" | "settings" | "overrides">,
): TenantConfig {
  const preset = TENANT_PRESETS[rec.type];
  const o = rec.overrides;
  const classification = {
    taxonomy: mergeTaxonomy(preset.taxonomy, o.taxonomy),
    relevanceMode: o.relevanceMode ?? preset.relevanceMode,
    relevanceThreshold: o.relevanceThreshold ?? preset.relevanceThreshold,
  };
  return {
    ...rec.settings,
    // 事例の識別は行の slug を正とする（settings.slug との食い違いは repo が読み出し時に弾く）
    slug: rec.slug,
    type: rec.type,
    status: rec.status,
    ...classification,
    binMinutes: o.binMinutes ?? preset.binMinutes,
    classifierVersion: classifierVersionOf(preset, classification),
  };
}

/**
 * 終了日（JST）を過ぎているか。終了日の当日いっぱいは監視中、翌日 00:00 JST から終了。
 */
export function isTenantMonitoringEnded(
  cfg: Pick<TenantConfig, "monitorEndDate">,
  now: number = Date.now(),
): boolean {
  const endExclusive = Date.parse(`${cfg.monitorEndDate}T00:00:00+09:00`) + DAY_MS;
  return now >= endExclusive;
}

/** draft / ended は終了日や開始日に関係なく監視対象外。 */
export function isTenantMonitoring(
  cfg: Pick<TenantConfig, "status" | "monitorStartAt" | "monitorEndDate">,
  now: number = Date.now(),
): boolean {
  if (cfg.status !== "active") return false;
  if (now < cfg.monitorStartAt) return false;
  return !isTenantMonitoringEnded(cfg, now);
}

/** 公開してよい項目だけを明示的に選ぶ（Blob に書かれる）。新項目は自動では漏れない。 */
export function toPublicConfig(cfg: TenantConfig): PublicTenantConfig {
  return {
    slug: cfg.slug,
    siteTitle: cfg.siteTitle,
    siteDescription: cfg.siteDescription,
    eyebrowLabel: cfg.eyebrowLabel,
    scheduleLabel: cfg.scheduleLabel,
    monitorStartAt: cfg.monitorStartAt,
    monitorEndDate: cfg.monitorEndDate,
    keyMoments: cfg.keyMoments,
    keyMomentLabel: cfg.keyMomentLabel,
    keyMomentValue: cfg.keyMomentValue,
    issuesUrl: cfg.issuesUrl,
    officialSourcesIntro: cfg.officialSourcesIntro,
    officialSources: cfg.officialSources,
    officialSourcesDisclaimer: cfg.officialSourcesDisclaimer,
    binMinutes: cfg.binMinutes,
    status: cfg.status,
    hasSearchlight: cfg.searchlightTopicId !== null,
  };
}
