import { describe, expect, it, vi } from "vitest";
import { YouTubeTranscript, YouTubeTranscriptError } from "../src/index";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

type Reply = Response | Error | ((call: Call) => Response | Promise<Response>);

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function errorBody(code: string, message = "boom", extra: Record<string, unknown> = {}) {
  return { error: { code, message, ...extra } };
}

/** A fake fetch that answers from a queue; the last reply repeats. */
function fakeFetch(replies: Reply[]) {
  const calls: Call[] = [];
  const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)]!;
    if (reply instanceof Error) throw reply;
    return typeof reply === "function" ? reply(call) : reply.clone();
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

function make(replies: Reply[], options: Record<string, unknown> = {}) {
  const f = fakeFetch(replies);
  const sleeps: number[] = [];
  const client = new YouTubeTranscript({
    apiKey: "ytt_test",
    baseUrl: "http://api.test/",
    fetch: f.impl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...options,
  });
  return { client, calls: f.calls, sleeps };
}

const SUCCESS = {
  status: "success",
  jobId: "job-1",
  language: "en",
  format: "json",
  transcript: { platform: "youtube", externalId: "jNQXAC9IVRw", lang: "en", segments: [{ text: "hi", start: 1 }] },
};

async function catchError(promise: Promise<unknown>): Promise<YouTubeTranscriptError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(YouTubeTranscriptError);
    return error as YouTubeTranscriptError;
  }
  throw new Error("expected the call to throw");
}

describe("构造与头部", () => {
  it("没有 key 时构造即报 API_KEY_REQUIRED，且不发请求", () => {
    const old = process.env.YTT_API_KEY;
    delete process.env.YTT_API_KEY;
    const f = fakeFetch([json({})]);
    try {
      let thrown: unknown;
      try {
        new YouTubeTranscript({ fetch: f.impl });
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(YouTubeTranscriptError);
      expect((thrown as YouTubeTranscriptError).code).toBe("API_KEY_REQUIRED");
      expect((thrown as YouTubeTranscriptError).status).toBe(0);
      expect(f.calls).toHaveLength(0);
    } finally {
      if (old !== undefined) process.env.YTT_API_KEY = old;
    }
  });

  it("从环境变量读取 key 与 baseUrl", async () => {
    const oldKey = process.env.YTT_API_KEY;
    const oldUrl = process.env.YTT_BASE_URL;
    process.env.YTT_API_KEY = "ytt_env";
    process.env.YTT_BASE_URL = "http://env.test///";
    try {
      const f = fakeFetch([json({ credits: { available: 3 } })]);
      const client = new YouTubeTranscript({ fetch: f.impl });
      await client.account.usage();
      expect(f.calls[0]!.url).toBe("http://env.test/v1/usage");
      expect(f.calls[0]!.headers.authorization).toBe("Bearer ytt_env");
    } finally {
      if (oldKey === undefined) delete process.env.YTT_API_KEY;
      else process.env.YTT_API_KEY = oldKey;
      if (oldUrl === undefined) delete process.env.YTT_BASE_URL;
      else process.env.YTT_BASE_URL = oldUrl;
    }
  });

  it("每个请求带 Authorization、User-Agent、Accept；有 body 时带 Content-Type；baseUrl 去掉末尾斜杠", async () => {
    const { client, calls } = make([json(SUCCESS)]);
    await client.transcripts.get("jNQXAC9IVRw");
    const call = calls[0]!;
    expect(call.url).toBe("http://api.test/v1/transcript");
    expect(call.headers.authorization).toBe("Bearer ytt_test");
    expect(call.headers["user-agent"]).toBe("youtubetranscript-net-typescript/0.1.1");
    expect(call.headers.accept).toBe("application/json");
    expect(call.headers["content-type"]).toBe("application/json");

    await client.account.usage();
    expect(calls[1]!.headers["content-type"]).toBeUndefined();
    expect(calls[1]!.headers["idempotency-key"]).toBeUndefined();
  });
});

describe("transcripts", () => {
  it("get 的请求体与 Idempotency-Key", async () => {
    const { client, calls } = make([json(SUCCESS)]);
    const result = await client.transcripts.get("https://youtu.be/jNQXAC9IVRw", {
      language: "en",
      format: "text",
      includeTimestamp: false,
      sendMetadata: true,
      confirmCredits: true,
    });
    expect(result.status).toBe("success");
    expect(calls[0]!.body).toEqual({
      url: "https://youtu.be/jNQXAC9IVRw",
      waitMs: 10000,
      language: "en",
      format: "text",
      includeTimestamp: false,
      sendMetadata: true,
      confirmCredits: true,
    });
    expect(calls[0]!.headers["idempotency-key"]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("未传的可选参数不进请求体", async () => {
    const { client, calls } = make([json(SUCCESS)]);
    await client.transcripts.get("jNQXAC9IVRw");
    expect(calls[0]!.body).toEqual({ url: "jNQXAC9IVRw", waitMs: 10000 });
  });

  it("每次调用生成新的 Idempotency-Key", async () => {
    const { client, calls } = make([json(SUCCESS)]);
    await client.transcripts.get("a");
    await client.transcripts.get("a");
    expect(calls[0]!.headers["idempotency-key"]).not.toBe(calls[1]!.headers["idempotency-key"]);
  });

  it("202 之后轮询 job 直到 success", async () => {
    const { client, calls, sleeps } = make([
      json({ status: "pending", jobId: "job-1" }, 202),
      json({ status: "processing", jobId: "job-1", stage: "asr" }),
      json(SUCCESS),
    ]);
    const result = await client.transcripts.get("jNQXAC9IVRw", { pollInterval: 2 });
    expect(result.transcript?.segments[0]?.start).toBe(1);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST http://api.test/v1/transcript",
      "GET http://api.test/v1/transcript/job/job-1",
      "GET http://api.test/v1/transcript/job/job-1",
    ]);
    expect(sleeps).toEqual([2000, 2000]);
  });

  it("job 失败：错误码取 error.code，没有就 TRANSCRIPT_FAILED", async () => {
    const a = make([
      json({ status: "processing", jobId: "j" }, 202),
      json({ status: "failed", jobId: "j", error: { code: "NO_TRANSCRIPT", message: "none" } }),
    ]);
    const errA = await catchError(a.client.transcripts.get("x"));
    expect(errA.code).toBe("NO_TRANSCRIPT");
    expect(errA.message).toBe("none");
    expect(errA.jobId).toBe("j");

    const b = make([json({ status: "processing", jobId: "j" }, 202), json({ status: "failed", jobId: "j" })]);
    const errB = await catchError(b.client.transcripts.get("x"));
    expect(errB.code).toBe("TRANSCRIPT_FAILED");
  });

  it("轮询超时抛 TIMEOUT 且带 jobId", async () => {
    // 用真实时钟：timeout 0.05 秒，pollInterval 0.01 秒
    const f = fakeFetch([json({ status: "pending", jobId: "job-9" }, 202), json({ status: "processing", jobId: "job-9" })]);
    const client = new YouTubeTranscript({ apiKey: "k", baseUrl: "http://api.test", fetch: f.impl });
    const err = await catchError(client.transcripts.get("x", { timeout: 0.05, pollInterval: 0.01 }));
    expect(err.code).toBe("TIMEOUT");
    expect(err.jobId).toBe("job-9");
    expect(err.status).toBe(0);
  });

  it("轮询里的 429 按 Retry-After 等待后继续，不算失败", async () => {
    const { client, sleeps, calls } = make(
      [
        json({ status: "pending", jobId: "j" }, 202),
        json(errorBody("RATE_LIMITED"), 429, { "retry-after": "3" }),
        json(SUCCESS),
      ],
      { maxRetries: 0 },
    );
    const result = await client.transcripts.get("x", { pollInterval: 1 });
    expect(result.status).toBe("success");
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([1000, 3000, 1000]);
  });

  it("单次请求超时抛 TIMEOUT（status 0，不重试）", async () => {
    // 让 fetch 尊重 abort
    const impl = vi.fn((_: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }) as unknown as typeof fetch;
    const client = new YouTubeTranscript({ apiKey: "k", baseUrl: "http://api.test", fetch: impl, timeout: 0.05 });
    const err = await catchError(client.account.usage());
    expect(err.code).toBe("TIMEOUT");
    expect(err.status).toBe(0);
    expect(err.retryable).toBe(false);
    expect(impl).toHaveBeenCalledTimes(1);
  });

  it("submit 只发一次并原样返回（结果或任务）", async () => {
    const a = make([json({ status: "pending", jobId: "j" }, 202)]);
    const job = await a.client.transcripts.submit("x", { waitMs: 0 });
    expect(job).toEqual({ status: "pending", jobId: "j" });
    expect(a.calls).toHaveLength(1);
    expect(a.calls[0]!.body).toEqual({ url: "x", waitMs: 0 });
    expect(a.calls[0]!.headers["idempotency-key"]).toBeTruthy();

    const b = make([json(SUCCESS)]);
    expect((await b.client.transcripts.submit("x")).status).toBe("success");
    expect(b.calls[0]!.body).toEqual({ url: "x" });
  });

  it("job / info / list / download / delete 的路径与参数", async () => {
    const { client, calls } = make([
      json({ status: "pending", jobId: "a/b" }),
      json({ title: "T" }),
      json({ transcripts: [], total: 0, page: 1, pageSize: 5, langs: [] }),
      new Response("1\n00:00:00,000 --> 00:00:01,000\nhi", { status: 200 }),
      json({ removed: true }),
    ]);
    await client.transcripts.job("a/b");
    await client.transcripts.info("https://www.youtube.com/watch?v=jNQXAC9IVRw");
    await client.transcripts.list({ q: "hi", pageSize: 5, sort: "title" });
    const srt = await client.transcripts.download("jNQXAC9IVRw", { format: "srt", language: "en" });
    const removed = await client.transcripts.delete("jNQXAC9IVRw", { language: "en" });

    expect(calls[0]!.url).toBe("http://api.test/v1/transcript/job/a%2Fb");
    expect(calls[1]!.url).toBe(
      "http://api.test/v1/transcript/info?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DjNQXAC9IVRw",
    );
    expect(calls[2]!.url).toBe("http://api.test/v1/library/transcripts?q=hi&sort=title&pageSize=5");
    expect(calls[3]!.url).toBe(
      "http://api.test/v1/library/transcripts/youtube/jNQXAC9IVRw/download?format=srt&language=en",
    );
    expect(srt).toContain("-->");
    expect(calls[4]!.method).toBe("DELETE");
    expect(calls[4]!.url).toBe("http://api.test/v1/library/transcripts/youtube/jNQXAC9IVRw?language=en");
    expect(removed).toEqual({ removed: true });
  });

  it("download 默认 txt，json 也按字符串返回", async () => {
    const { client, calls } = make([new Response("plain"), new Response('{"a":1}', { headers: { "content-type": "application/json" } })]);
    expect(await client.transcripts.download("v")).toBe("plain");
    expect(calls[0]!.url).toContain("format=txt");
    expect(await client.transcripts.download("v", { format: "json" })).toBe('{"a":1}');
  });
});

describe("batches", () => {
  it("create：items 转成 [{url}]，返回响应里的 batch", async () => {
    const { client, calls } = make([json({ batch: { id: "b1", status: "pending" } }, 202)]);
    const batch = await client.batches.create({ items: ["u1", "u2"], language: "en", name: "n" });
    expect(batch.id).toBe("b1");
    expect(calls[0]!.url).toBe("http://api.test/v1/batch");
    expect(calls[0]!.body).toEqual({ items: [{ url: "u1" }, { url: "u2" }], language: "en", name: "n" });
    expect(calls[0]!.headers["idempotency-key"]).toBeUndefined();
  });

  it("create：三选一，缺少或多给都在本地报 INVALID_REQUEST", async () => {
    const { client, calls } = make([json({})]);
    for (const opts of [{}, { items: ["a"], playlist: "p" }, { playlist: "p", channel: "c" }, { items: [] }]) {
      const err = await catchError(client.batches.create(opts));
      expect(err.code).toBe("INVALID_REQUEST");
      expect(err.status).toBe(0);
    }
    expect(calls).toHaveLength(0);
  });

  it("create 的 playlist / channel 与 limit", async () => {
    const { client, calls } = make([json({ batch: { id: "b" } }, 202)]);
    await client.batches.create({ playlist: "PL1", limit: 5 });
    expect(calls[0]!.body).toEqual({ playlist: "PL1", limit: 5 });
  });

  it("get 带分页参数；wait 轮询到 completed 并返回最后一次 get", async () => {
    const { client, calls, sleeps } = make([
      json({ batch: { id: "b", status: "processing" }, items: [] }),
      json({ batch: { id: "b", status: "completed" }, items: [{ status: "success" }] }),
    ]);
    const page = await client.batches.wait("b", { pollInterval: 3 });
    expect(page.batch.status).toBe("completed");
    expect(page.items).toHaveLength(1);
    expect(sleeps).toEqual([3000, 3000]);
    expect(calls).toHaveLength(2);

    const g = make([json({ batch: { id: "b" }, items: [] })]);
    await g.client.batches.get("b", { maxResults: 10, pageToken: "t" });
    expect(g.calls[0]!.url).toBe("http://api.test/v1/batch/b?maxResults=10&pageToken=t");
  });

  it("wait：failed 也结束；超时抛 TIMEOUT", async () => {
    const a = make([json({ batch: { id: "b", status: "failed" }, items: [] })]);
    expect((await a.client.batches.wait("b")).batch.status).toBe("failed");

    const f = fakeFetch([json({ batch: { id: "b", status: "processing" }, items: [] })]);
    const client = new YouTubeTranscript({ apiKey: "k", baseUrl: "http://api.test", fetch: f.impl });
    const err = await catchError(client.batches.wait("b", { timeout: 0.05, pollInterval: 0.01 }));
    expect(err.code).toBe("TIMEOUT");
  });

  it("export 返回字节，timestamps 变成字符串参数", async () => {
    const { client, calls } = make([new Response(new Uint8Array([0x50, 0x4b, 3, 4]))]);
    const bytes = await client.batches.export("b", { files: "srt", timestamps: false });
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(bytes.slice(0, 2))).toEqual([0x50, 0x4b]);
    expect(calls[0]!.url).toBe("http://api.test/v1/batch/b/export?format=zip&files=srt&timestamps=false");
  });

  it("retry 与 delete 的路径", async () => {
    const { client, calls } = make([json({ batch: {}, retried: 1, credits: 1 }), json({ removed: true })]);
    expect((await client.batches.retry("b")).retried).toBe(1);
    expect(await client.batches.delete("b")).toEqual({ removed: true });
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("http://api.test/v1/batch/b/retry");
    expect(calls[1]!.method).toBe("DELETE");
    expect(calls[1]!.url).toBe("http://api.test/v1/library/batches/b");
  });
});

describe("错误映射", () => {
  it("服务端错误体 → code、message、status、requestId、details、retryAfter", async () => {
    const { client } = make(
      [
        json(errorBody("LANGUAGE_NOT_AVAILABLE", "no such language", { availableLanguages: ["en", "de"] }), 404, {
          "x-request-id": "req-7",
        }),
      ],
    );
    const err = await catchError(client.transcripts.get("x"));
    expect(err.status).toBe(404);
    expect(err.code).toBe("LANGUAGE_NOT_AVAILABLE");
    expect(err.message).toBe("no such language");
    expect(err.requestId).toBe("req-7");
    expect(err.details).toEqual({ code: "LANGUAGE_NOT_AVAILABLE", message: "no such language", availableLanguages: ["en", "de"] });
    expect(err.retryable).toBe(false);
    expect(err.retryAfter).toBeNull();
    expect(err.name).toBe("YouTubeTranscriptError");
    expect(err).toBeInstanceOf(Error);
  });

  it("非 JSON 响应用 HTTP_<status>", async () => {
    const { client } = make([new Response("<html>bad gateway</html>", { status: 502 })], { maxRetries: 0 });
    const err = await catchError(client.account.usage());
    expect(err.code).toBe("HTTP_502");
    expect(err.status).toBe(502);
    expect(err.message).toContain("bad gateway");
    expect(err.retryable).toBe(true);
  });

  it("网络错误 → NETWORK_ERROR，retryable 为真", async () => {
    const { client } = make([new TypeError("fetch failed")], { maxRetries: 0 });
    const err = await catchError(client.account.usage());
    expect(err.code).toBe("NETWORK_ERROR");
    expect(err.status).toBe(0);
    expect(err.retryable).toBe(true);
  });

  it("429 带 Retry-After；retryable 对 4xx（非 429）为假", async () => {
    const { client } = make([json(errorBody("RATE_LIMITED"), 429, { "retry-after": "7" })], { maxRetries: 0 });
    const err = await catchError(client.account.usage());
    expect(err.retryAfter).toBe(7);
    expect(err.retryable).toBe(true);

    const b = make([json(errorBody("INVALID_API_KEY"), 401)]);
    const e401 = await catchError(b.client.account.usage());
    expect(e401.retryable).toBe(false);
  });

  it("200 但不是 JSON → INVALID_RESPONSE", async () => {
    const { client } = make([new Response("not json", { status: 200 })]);
    const err = await catchError(client.account.usage());
    expect(err.code).toBe("INVALID_RESPONSE");
  });
});

describe("重试规则", () => {
  it("GET 遇到 5xx 重试，最多 maxRetries 次；退避 0.5s × 2^n 加抖动", async () => {
    const { client, calls, sleeps } = make([
      json(errorBody("UNAVAILABLE"), 503),
      json(errorBody("UNAVAILABLE"), 503),
      json({ credits: { available: 1 } }),
    ]);
    const usage = await client.account.usage();
    expect(usage.credits.available).toBe(1);
    expect(calls).toHaveLength(3);
    expect(sleeps[0]).toBeGreaterThanOrEqual(500);
    expect(sleeps[0]).toBeLessThan(750);
    expect(sleeps[1]).toBeGreaterThanOrEqual(1000);
    expect(sleeps[1]).toBeLessThan(1250);
  });

  it("超过 maxRetries 就抛出最后一次的错误", async () => {
    const { client, calls } = make([json(errorBody("UNAVAILABLE"), 503, { "x-request-id": "r" })], { maxRetries: 2 });
    const err = await catchError(client.account.usage());
    expect(err.status).toBe(503);
    expect(calls).toHaveLength(3);
  });

  it("maxRetries 为 0 不重试", async () => {
    const { client, calls } = make([json(errorBody("UNAVAILABLE"), 503)], { maxRetries: 0 });
    await catchError(client.account.usage());
    expect(calls).toHaveLength(1);
  });

  it("有 Retry-After 用它，上限 60 秒", async () => {
    const { client, sleeps } = make([
      json(errorBody("RATE_LIMITED"), 429, { "retry-after": "2" }),
      json(errorBody("RATE_LIMITED"), 429, { "retry-after": "500" }),
      json({ credits: {} }),
    ]);
    await client.account.usage();
    expect(sleeps).toEqual([2000, 60000]);
  });

  it("网络错误的 GET 会重试", async () => {
    const { client, calls } = make([new TypeError("reset"), json({ credits: {} })]);
    await client.account.usage();
    expect(calls).toHaveLength(2);
  });

  it("不可重试的错误（4xx）不重试", async () => {
    const { client, calls } = make([json(errorBody("INVALID_VIDEO"), 400)]);
    await catchError(client.transcripts.info("bad"));
    expect(calls).toHaveLength(1);
  });

  it("DELETE 会重试", async () => {
    const { client, calls } = make([json(errorBody("UNAVAILABLE"), 500), json({ removed: true })]);
    await client.batches.delete("b");
    expect(calls).toHaveLength(2);
  });

  it("POST /v1/transcript 带 Idempotency-Key 重试，且每次复用同一个键", async () => {
    const { client, calls } = make([
      json(errorBody("RATE_LIMITED"), 429),
      new TypeError("socket hang up"),
      json(SUCCESS),
    ]);
    await client.transcripts.get("jNQXAC9IVRw");
    expect(calls).toHaveLength(3);
    const keys = calls.map((c) => c.headers["idempotency-key"]);
    expect(keys[0]).toBeTruthy();
    expect(new Set(keys).size).toBe(1);
    expect(calls.every((c) => c.method === "POST")).toBe(true);
  });

  it("submit 同样重试并复用同一个键", async () => {
    const { client, calls } = make([json(errorBody("UNAVAILABLE"), 502), json({ status: "pending", jobId: "j" }, 202)]);
    await client.transcripts.submit("x");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.headers["idempotency-key"]).toBe(calls[1]!.headers["idempotency-key"]);
  });

  it("POST /v1/batch 不重试", async () => {
    const { client, calls } = make([json(errorBody("UNAVAILABLE"), 503), json({ batch: { id: "b" } }, 202)]);
    const err = await catchError(client.batches.create({ items: ["u"] }));
    expect(err.status).toBe(503);
    expect(calls).toHaveLength(1);
  });

  it("POST /v1/batch/{id}/retry 不重试", async () => {
    const { client, calls } = make([json(errorBody("RATE_LIMITED"), 429), json({ batch: {}, retried: 1, credits: 1 })]);
    await catchError(client.batches.retry("b"));
    expect(calls).toHaveLength(1);
  });
});
