import { beforeEach, describe, expect, it, vi } from "vitest";

const migrate = vi.hoisted(() => vi.fn<() => Promise<{ files: string[] }>>());
vi.mock("@/lib/db", () => ({ migrate }));

describe("ensureMigrated", () => {
  beforeEach(() => {
    vi.resetModules();
    migrate.mockReset();
  });

  it("成功したら以後は流さない", async () => {
    migrate.mockResolvedValue({ files: [] });
    const { ensureMigrated } = await import("./migrate-once");
    await ensureMigrated();
    await ensureMigrated();
    expect(migrate).toHaveBeenCalledOnce();
  });

  it("失敗は覚えず、次の呼び出しで流し直す", async () => {
    migrate.mockRejectedValueOnce(new Error("duplicate key")).mockResolvedValue({ files: [] });
    const { ensureMigrated } = await import("./migrate-once");
    await expect(ensureMigrated()).rejects.toThrow("duplicate key");
    await expect(ensureMigrated()).resolves.toBeUndefined();
    expect(migrate).toHaveBeenCalledTimes(2);
  });
});
