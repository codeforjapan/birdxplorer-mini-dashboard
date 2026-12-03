import { bigintToNumber, parseJsonbMaybe, sql } from "./db";
import type { JobName, JobRun } from "./types";

/**
 * 削除された kv.ts の置き換え。責務は同じ（重複排除・再試行キュー・ジョブ実行記録）で、
 * 置き場所が Upstash Redis から Postgres の retry_queue / job_runs テーブルに
 * 変わっただけ。キー名は docs/spec.md §5.1 の命名をそのまま踏襲する。
 *
 * 取得カーソル（旧 `cursor:last_note_created_at`）は廃止した。上流が古い createdAt の
 * ノートを後から追加してくるため、単調前進するカーソルでは取りこぼす（ingest/route.ts）。
 */

// ── 重複排除 ─────────────────────────────────────────────────

/**
 * 旧 `seen:note_ids`（KV の set）の置き換え。notes テーブルの主キーが
 * そのまま「見た/取り込んだ」の記録になるため、専用の集合を別途持つ必要がない。
 *
 * 分類に失敗したノートは意図的に notes に入れない（リトライキュー行きにする）ため、
 * ここで「未処理」と判定されて次回また取得対象になるのが正しい再試行経路。
 */
export async function filterUnseen(tenantId: string, noteIds: readonly string[]): Promise<string[]> {
  if (noteIds.length === 0) return [];

  // 同じ note_id が別の事例に既にあっても、この事例では未処理として扱う
  const rows = await sql()`
    select note_id from notes
    where tenant_id = ${tenantId} and note_id = any(${noteIds as string[]}::text[])`;
  const seen = new Set(rows.map((r) => String(r.note_id)));
  return noteIds.filter((id) => !seen.has(id));
}

// ── 再試行キュー ─────────────────────────────────────────────

export type RetryQueueEntry = {
  noteId: string;
  /** epoch ms */
  enqueuedAt: number;
  /** このノートで何回目の失敗か（1始まり）。 */
  attempts: number;
  reason: string | null;
};

type RetryQueueRow = {
  note_id: string;
  enqueued_at: string | number;
  attempts: number;
  reason: string | null;
};

function mapRetryRow(row: RetryQueueRow): RetryQueueEntry {
  return {
    noteId: row.note_id,
    enqueuedAt: bigintToNumber(row.enqueued_at),
    attempts: row.attempts,
    reason: row.reason,
  };
}

/**
 * 再試行キューに積む。同じ noteId が既にあれば attempts をインクリメントする
 * （2回目以降の分類失敗を重複行ではなく1行の再試行回数として記録するため）。
 */
export async function enqueueRetry(
  tenantId: string,
  noteId: string,
  reason: string | null,
  now: number = Date.now(),
): Promise<void> {
  await sql()`
    insert into retry_queue (tenant_id, note_id, enqueued_at, attempts, reason)
    values (${tenantId}, ${noteId}, ${now}, 1, ${reason})
    on conflict (tenant_id, note_id) do update set
      attempts = retry_queue.attempts + 1,
      enqueued_at = excluded.enqueued_at,
      reason = excluded.reason
  `;
}

/**
 * 古い順に最大 limit 件を取り出し、キューから取り除く。
 * DELETE ... WHERE note_id IN (SELECT ... LIMIT n) は1つの SQL 文として原子的に
 * 実行されるため、複数 cron 実行が重なっても同じ行を二重に取り出すことはない。
 *
 * attempts の閾値による「諦め」判定はここではしない（呼び出し側が attempts を見て
 * 判断する）。すでにキューから外れた行を黙って捨てるのではなく、必ず戻り値として
 * 返すことで、呼び出し側が「恒久的に失敗しているノート」をログ等に残す機会を保つ。
 */
export async function drainRetryQueue(tenantId: string, limit: number): Promise<RetryQueueEntry[]> {
  // 外側にも tenant_id を入れるのは、副問い合わせが選んだ note_id が別の事例の同じ note_id の行まで
  // 巻き込んで削除しないため
  const rows = await sql()`
    delete from retry_queue
    where tenant_id = ${tenantId}
      and note_id in (
        select note_id from retry_queue
        where tenant_id = ${tenantId}
        order by enqueued_at asc limit ${limit}
      )
    returning note_id, enqueued_at, attempts, reason
  `;
  return rows.map((r) => mapRetryRow(r as unknown as RetryQueueRow));
}

export async function countRetryQueue(tenantId: string): Promise<number> {
  const rows = await sql()`select count(*)::int as count from retry_queue where tenant_id = ${tenantId}`;
  return Number(rows[0]?.count ?? 0);
}

// ── ジョブ実行記録 ───────────────────────────────────────────

type JobRunRow = {
  job: string;
  started_at: string | number;
  finished_at: string | number;
  ok: boolean;
  stats: unknown;
  error: string | null;
};

function mapJobRunRow(row: JobRunRow): JobRun {
  const stats = parseJsonbMaybe(row.stats);
  return {
    job: row.job,
    startedAt: bigintToNumber(row.started_at),
    finishedAt: bigintToNumber(row.finished_at),
    ok: row.ok,
    stats: (stats ?? {}) as Record<string, number>,
    error: row.error,
  };
}

/** 事例×job ごとに最新の実行結果だけを保持する（(tenant_id, job) が主キー）。 */
export async function recordRun(tenantId: string, run: JobRun): Promise<void> {
  await sql()`
    insert into job_runs (tenant_id, job, started_at, finished_at, ok, stats, error)
    values (
      ${tenantId},
      ${run.job},
      ${run.startedAt},
      ${run.finishedAt},
      ${run.ok},
      ${JSON.stringify(run.stats)}::jsonb,
      ${run.error}
    )
    on conflict (tenant_id, job) do update set
      started_at = excluded.started_at,
      finished_at = excluded.finished_at,
      ok = excluded.ok,
      stats = excluded.stats,
      error = excluded.error
  `;
}

// ── 実行中の印（リース） ─────────────────────────────────────

/**
 * 事例×名前ごとの実行中の印を取る。取れたら解放用のトークン、他が持っていれば null。
 *
 * Neon の HTTP ドライバはセッションを持たず advisory lock が使えないため、1文の upsert で
 * 「期限切れのときだけ上書き」する。異常終了で解放されなくても ttlMs で自然に切れる。
 */
export async function acquireLease(
  tenantId: string,
  name: string,
  ttlMs: number,
  now: number = Date.now(),
): Promise<string | null> {
  const token = crypto.randomUUID();
  const rows = await sql()`
    insert into app_state (tenant_id, key, value)
    values (${tenantId}, ${`lease:${name}`}, ${JSON.stringify({ token, until: now + ttlMs })}::jsonb)
    on conflict (tenant_id, key) do update set value = excluded.value, updated_at = now()
    where (app_state.value->>'until')::bigint <= ${now}
    returning key
  `;
  return rows.length > 0 ? token : null;
}

/** 自分が取った印だけを消す（期限切れ後に他が取り直した印は消さない）。 */
export async function releaseLease(tenantId: string, name: string, token: string): Promise<void> {
  await sql()`
    delete from app_state
    where tenant_id = ${tenantId} and key = ${`lease:${name}`} and value->>'token' = ${token}
  `;
}

export async function getRun(tenantId: string, job: JobName): Promise<JobRun | null> {
  const rows = await sql()`
    select job, started_at, finished_at, ok, stats, error
    from job_runs
    where tenant_id = ${tenantId} and job = ${job}
  `;
  if (rows.length === 0) return null;
  return mapJobRunRow(rows[0] as unknown as JobRunRow);
}
