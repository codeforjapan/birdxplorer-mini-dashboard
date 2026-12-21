import { copy, del, list, put } from "@vercel/blob";
import { env } from "./env";
import { isValidSlug } from "./tenant/slug";

/**
 * データ本体の置き場（公開読み取り）。
 *
 * 公開URLは store ID を含むため env では持たず、list() で解決する。
 * pathname は決定的にする（addRandomSuffix: false）ので、日次レポートの
 * 永続URLも安定する。
 */

/**
 * 事例ごとの Blob パス。slug をそのままパスに埋め込むので、ここで形式を検証する
 * （`../x` のような値で他の事例や共有領域を指させないため）。
 */
export function tenantPaths(slug: string) {
  if (!isValidSlug(slug)) throw new Error(`不正な slug です: ${JSON.stringify(slug)}`);
  const base = `tenants/${slug}`;
  return {
    // 末尾の "/" まで含める（slug が前方一致する別の事例 kumamoto と kumamoto-2 を拾わない）
    prefix: `${base}/`,
    notes: `${base}/data/notes.json`,
    timeline: `${base}/data/timeline.json`,
    clusters: `${base}/data/clusters.json`,
    crossPosts: `${base}/data/cross-posts.json`,
    dailyReport: (isoDay: string) => `${base}/reports/daily/${isoDay}.md`,
    cumulativeReport: `${base}/reports/cumulative.md`,
    config: `${base}/config.json`,
  };
}

/** 事例一覧（dispatch が DB を起こさず監視中の事例を知るための公開スナップショット）。 */
export const TENANT_INDEX_PATH = "tenants/index.json";

/**
 * put() の cacheControlMaxAge（秒）。@vercel/blob は既定で1ヶ月キャッシュするが、
 * それは「data/*.json を10分毎に上書きし、フロントが読む」この用途には長すぎる
 * （CDN 側が古い応答を最大1ヶ月返し続けかねない）。
 *
 * - SNAPSHOT: data/*.json（10分更新）と cumulative report（日次更新・ただし上書きされ得る）は
 *   どちらも「更新され得るファイル」なので、10分毎の更新に合わせて600秒にする。
 * - IMMUTABLE: 日次ダイジェストは書き込み後に内容が変わらない（writeText の
 *   immutable オプションが再書き込み自体を拒否する）ので、長寿命キャッシュにしてよい。
 */
const SNAPSHOT_MAX_AGE = 600;
const IMMUTABLE_MAX_AGE = 60 * 60 * 24 * 365;

function token(): string {
  return env().BLOB_READ_WRITE_TOKEN;
}

async function resolveUrl(pathname: string): Promise<string | null> {
  const { blobs } = await list({ prefix: pathname, limit: 1000, token: token() });
  return blobs.find((b) => b.pathname === pathname)?.url ?? null;
}

type ReadOptions = {
  /**
   * ISR の再検証間隔（秒）。常に最新が要る読み取り（cron など）と、動的なページで 2MB を超えうる data/*.json を読むときは false を渡す。
   */
  revalidate?: number | false;
};

function fetchBlob(url: string, opts: ReadOptions): Promise<Response> {
  return fetch(
    url,
    opts.revalidate === false
      ? { cache: "no-store" }
      : { next: { revalidate: opts.revalidate ?? 600 } },
  );
}

async function read(pathname: string, opts: ReadOptions = {}): Promise<string | null> {
  const url = await resolveUrl(pathname);
  if (!url) return null;

  const res = await fetchBlob(url, opts);
  if (!res.ok) return null;
  return res.text();
}

/** 取得できない・壊れている場合は null。呼び出し側でフォールバックする。 */
export async function readJson<T>(pathname: string, opts?: ReadOptions): Promise<T | null> {
  const text = await read(pathname, opts);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/**
 * トップページが data/*.json を読む口。Next のデータキャッシュは 2MB を超える応答を保存できず、小さいうちに
 * 入った古い版が再検証のたびに置き換えに失敗して残り続けるので、通さずに Blob CDN に任せる。
 * no-store なので動的なページ専用（ISR のページで使うと再生成時に DYNAMIC_SERVER_USAGE になる）。
 * ISR のページは要らない。再生成では古い版を使わず取り直すので、保存に失敗しても新しい版で描かれる（issue #30）。
 */
export async function readSnapshotJson<T>(pathname: string): Promise<T | null> {
  return readJson<T>(pathname, { revalidate: false });
}

export async function readText(pathname: string, opts?: ReadOptions): Promise<string | null> {
  return read(pathname, opts);
}

/**
 * 「無い」と「読めない」を区別する読み取り。無いときだけ null を返し、HTTP エラーや通信失敗は例外にする。
 * 読めなかったのを「無い」と扱うと困る呼び出し元（dispatch の事例一覧・公開設定）のためのもの。
 */
export async function readTextStrict(pathname: string, opts: ReadOptions = {}): Promise<string | null> {
  const url = await resolveUrl(pathname);
  if (!url) return null;

  const res = await fetchBlob(url, opts);
  // 一覧に出た直後の削除などで実体が消えている場合も「無い」
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Blob の読み取りに失敗: ${pathname} (HTTP ${res.status})`);
  return res.text();
}

export async function writeJson(
  pathname: string,
  value: unknown,
  opts: { maxAgeSeconds?: number } = {},
): Promise<string> {
  const { url } = await put(pathname, JSON.stringify(value), {
    access: "public",
    contentType: "application/json; charset=utf-8",
    addRandomSuffix: false,
    allowOverwrite: true,
    cacheControlMaxAge: opts.maxAgeSeconds ?? SNAPSHOT_MAX_AGE,
    token: token(),
  });
  return url;
}

export async function writeText(
  pathname: string,
  value: string,
  /** 日次ダイジェストは確定後に書き換えない。既存があれば上書きせず false を返す。 */
  opts: { immutable?: boolean } = {},
): Promise<string | false> {
  if (opts.immutable && (await resolveUrl(pathname))) return false;

  const { url } = await put(pathname, value, {
    access: "public",
    contentType: "text/markdown; charset=utf-8",
    addRandomSuffix: false,
    allowOverwrite: !opts.immutable,
    cacheControlMaxAge: opts.immutable ? IMMUTABLE_MAX_AGE : SNAPSHOT_MAX_AGE,
    token: token(),
  });
  return url;
}

/** 無ければ何もしない。 */
export async function deleteBlob(pathname: string): Promise<void> {
  const url = await resolveUrl(pathname);
  if (url) await del(url, { token: token() });
}

/** 日次ダイジェストの一覧（新しい順の "YYYY-MM-DD"）。アーカイブリンクの生成に使う。 */
export async function listDailyReports(slug: string): Promise<string[]> {
  // 接頭辞は tenantPaths 経由で作る（slug の検証を通し、他の事例の日次レポートを拾わない）
  const prefix = tenantPaths(slug).dailyReport("").replace(/\.md$/, "");
  const { blobs } = await list({ prefix, limit: 1000, token: token() });
  return blobs
    .map((b) => b.pathname.slice(prefix.length).match(/^(\d{4}-\d{2}-\d{2})\.md$/)?.[1])
    .filter((d): d is string => Boolean(d))
    .sort()
    .reverse();
}

async function listTenantBlobs(slug: string): Promise<{ pathname: string; url: string }[]> {
  const { prefix } = tenantPaths(slug);
  const out: { pathname: string; url: string }[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ prefix, limit: 1000, cursor, token: token() });
    out.push(...page.blobs.map((b) => ({ pathname: b.pathname, url: b.url })));
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor !== undefined);
  return out;
}

/**
 * 事例の Blob をすべて別の slug の下に写す（slug の付け替え用）。
 * copy は cacheControlMaxAge と contentType を引き継がないので、書き込み時と同じ値を付け直す。
 */
export async function copyTenantBlobs(from: string, to: string): Promise<string[]> {
  const src = tenantPaths(from).prefix;
  const dst = tenantPaths(to).prefix;
  const blobs = await listTenantBlobs(from);
  for (const b of blobs) {
    const isMarkdown = b.pathname.endsWith(".md");
    await copy(b.url, dst + b.pathname.slice(src.length), {
      access: "public",
      contentType: isMarkdown ? "text/markdown; charset=utf-8" : "application/json; charset=utf-8",
      addRandomSuffix: false,
      allowOverwrite: true,
      cacheControlMaxAge: b.pathname.includes("/reports/daily/") ? IMMUTABLE_MAX_AGE : SNAPSHOT_MAX_AGE,
      token: token(),
    });
  }
  return blobs.map((b) => b.pathname);
}

export async function deleteTenantBlobs(slug: string): Promise<string[]> {
  const blobs = await listTenantBlobs(slug);
  if (blobs.length > 0) await del(blobs.map((b) => b.url), { token: token() });
  return blobs.map((b) => b.pathname);
}
