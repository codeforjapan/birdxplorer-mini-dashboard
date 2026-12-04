import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { chatJson } from "./client";

const params = {
  attribution: { githubRepo: "o/r", appTitle: "t" },
  stage: "test",
  systemPrompt: "s",
  userPayload: {},
  jsonSchema: {},
  schemaName: "x",
  zodSchema: z.object({ a: z.number() }),
};

const completion = (content: string, finishReason: string | null = "stop") =>
  new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: finishReason }] }));

beforeEach(() => {
  vi.stubEnv("OPENROUTER_API_KEY", "k");
  vi.stubEnv("OPENROUTER_MODEL", "m");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("chatJson", () => {
  it("出力が上限で切れたら聞き直さずに理由を返す", async () => {
    const fetchMock = vi.fn(async () => completion('{"a":', "length"));
    vi.stubGlobal("fetch", fetchMock);

    const r = await chatJson(params);

    expect(r).toEqual({ ok: false, reason: "output truncated (finish_reason=length)" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("本文の受信中に打ち切られたら timeout として再試行する", async () => {
    const aborted = new Response("{}");
    vi.spyOn(aborted, "json").mockRejectedValue(new DOMException("timed out", "TimeoutError"));
    const fetchMock = vi.fn().mockResolvedValueOnce(aborted).mockResolvedValueOnce(completion('{"a":1}'));
    vi.stubGlobal("fetch", fetchMock);

    const r = await chatJson(params);

    expect(r).toEqual({ ok: true, data: { a: 1 } });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("timeout while reading body"));
  });

  it("最後の要求は予算の残りで打ち切る", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => completion('{"a":1}')),
    );

    await chatJson({ ...params, timeoutMs: 90_000, wallBudgetMs: 2_000 });

    expect(timeout.mock.calls[0][0]).toBeLessThanOrEqual(2_000);
  });

  it("予算の残りが1秒未満なら要求を出さない", async () => {
    const fetchMock = vi.fn(async () => completion('{"a":1}'));
    vi.stubGlobal("fetch", fetchMock);

    const r = await chatJson({ ...params, wallBudgetMs: 500 });

    expect(r.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maxTokens と model は指定したときだけ既定を置き換える", async () => {
    const fetchMock = vi.fn(async () => completion('{"a":1}'));
    vi.stubGlobal("fetch", fetchMock);

    await chatJson({ ...params, maxTokens: 500, model: "other" });
    await chatJson(params);

    const bodies = fetchMock.mock.calls.map((c) => JSON.parse((c as unknown as [string, RequestInit])[1].body as string));
    expect(bodies[0]).toMatchObject({ max_tokens: 500, model: "other" });
    expect(bodies[1]).not.toHaveProperty("max_tokens");
    expect(bodies[1].model).toBe("m");
  });
});
