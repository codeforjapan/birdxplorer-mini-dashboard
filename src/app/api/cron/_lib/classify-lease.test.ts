import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TenantJobBody, TenantSkipGate } from "@/lib/cron";
import type { TenantConfig, TenantRecord } from "@/lib/tenant/types";

const m = vi.hoisted(() => ({
  acquireLease: vi.fn<(slug: string, name: string, ttlMs: number) => Promise<string | null>>(),
  releaseLease: vi.fn<(slug: string, name: string, token: string) => Promise<void>>(),
  captured: null as { body: TenantJobBody; gate: TenantSkipGate } | null,
}));

vi.mock("@/lib/state", () => ({ acquireLease: m.acquireLease, releaseLease: m.releaseLease }));
// ゲートと本体の呼び出し順は cron.ts の責務なので、ここでは渡されたものを順に呼ぶ
vi.mock("@/lib/cron", () => ({
  runTenantCronJob: async (_job: string, _req: Request, body: TenantJobBody, gate: TenantSkipGate) => {
    m.captured = { body, gate };
    return new Response(null);
  },
}));

import { runWithClassifyLease } from "./classify-lease";

const cfg = { slug: "t" } as TenantConfig;
const rec = { slug: "t" } as TenantRecord;

async function start(body: TenantJobBody): Promise<{ gate: () => Promise<string | null>; run: () => Promise<unknown> }> {
  await runWithClassifyLease("ingest", new Request("https://example.com"), 300, body);
  const c = m.captured!;
  return { gate: async () => c.gate(cfg), run: () => c.body(cfg, rec) };
}

describe("runWithClassifyLease", () => {
  beforeEach(() => {
    m.acquireLease.mockReset();
    m.releaseLease.mockReset().mockResolvedValue(undefined);
  });

  it("印が取れたら実行し、終わったら自分の印を解放する。期限は maxDuration より長い", async () => {
    m.acquireLease.mockResolvedValue("tok");
    const job = await start(async () => ({ n: 1 }));
    expect(await job.gate()).toBeNull();
    expect(m.acquireLease).toHaveBeenCalledWith("t", "classify", 330_000);
    expect(await job.run()).toEqual({ n: 1 });
    expect(m.releaseLease).toHaveBeenCalledWith("t", "classify", "tok");
  });

  it("本体が失敗しても印を解放する", async () => {
    m.acquireLease.mockResolvedValue("tok");
    const job = await start(async () => {
      throw new Error("boom");
    });
    await job.gate();
    await expect(job.run()).rejects.toThrow("boom");
    expect(m.releaseLease).toHaveBeenCalledOnce();
  });

  it("印が取れなければ classify-running で skip する", async () => {
    m.acquireLease.mockResolvedValue(null);
    const job = await start(async () => ({}));
    expect(await job.gate()).toBe("classify-running");
  });
});
