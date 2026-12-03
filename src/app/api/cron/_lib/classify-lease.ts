import { runTenantCronJob, type TenantJobBody } from "@/lib/cron";
import { acquireLease, releaseLease } from "@/lib/state";
import type { JobName } from "@/lib/types";

/**
 * 新しいクラスタを採番するジョブ（ingest・reclassify）を、事例ごとに1本だけ走らせる。
 *
 * どちらも readClusters の結果から「既存の最大値+1」で ID を振って upsert するため、同じ事例で
 * 重なると同じ ID を二重に採番し、後から書いた方が名前を上書きする。ingest は dispatch の枠ずれで
 * 約2分間隔で2回呼ばれ得て（cron-dispatch.ts）、reclassify は手動で ingest と重なり得る。
 * 印が取れなければ `classify-running` で skip する（実行記録は書かない）。
 */
export function runWithClassifyLease(
  job: JobName,
  req: Request,
  maxDurationSeconds: number,
  body: TenantJobBody,
): Promise<Response> {
  // 異常終了で解放されなかった印は maxDuration の少し後に切れる（ingest の次の枠は10分後）
  const ttlMs = (maxDurationSeconds + 30) * 1000;
  let lease: string | null = null;
  return runTenantCronJob(
    job,
    req,
    async (cfg, rec) => {
      try {
        return await body(cfg, rec);
      } finally {
        if (lease) {
          await releaseLease(cfg.slug, "classify", lease).catch((e) => console.error(`[${job}] 印の解放に失敗`, e));
        }
      }
    },
    async (cfg) => {
      lease = await acquireLease(cfg.slug, "classify", ttlMs);
      return lease ? null : "classify-running";
    },
  );
}
