import { YouTubeTranscriptError } from "./errors";
import type {
  Batch,
  BatchCreateOptions,
  BatchExportOptions,
  BatchGetOptions,
  BatchPage,
  BatchRetryResult,
  BatchWaitOptions,
  ClientOptions,
  DeleteTranscriptOptions,
  DownloadOptions,
  ListOptions,
  Removed,
  TranscriptGetOptions,
  TranscriptJob,
  TranscriptList,
  TranscriptResult,
  TranscriptSubmitOptions,
  Usage,
  VideoInfo,
} from "./types";

export const VERSION = "0.1.0";
const USER_AGENT = `youtubetranscript-net-typescript/${VERSION}`;
const DEFAULT_BASE_URL = "https://api.youtubetranscript.net";
const MAX_RETRY_AFTER_SECONDS = 60;

type Query = Record<string, string | number | boolean | undefined>;
type ResponseType = "json" | "text" | "bytes";

interface RequestSpec {
  method: "GET" | "POST" | "DELETE";
  path: string;
  query?: Query;
  body?: unknown;
  headers?: Record<string, string>;
  /** Whether a retryable failure is retried automatically. */
  retry: boolean;
  responseType?: ResponseType;
}

interface Transport {
  request<T>(spec: RequestSpec): Promise<T>;
  readonly sleep: (ms: number) => Promise<void>;
}

function readEnv(name: string): string | undefined {
  try {
    if (typeof process !== "undefined" && process.env && process.env[name]) {
      return process.env[name];
    }
  } catch {
    // ignore: environment not readable
  }
  try {
    const deno = (globalThis as { Deno?: { env?: { get(name: string): string | undefined } } }).Deno;
    const value = deno?.env?.get(name);
    if (value) return value;
  } catch {
    // ignore: permission denied
  }
  return undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function uuidV4(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, (at - Date.now()) / 1000);
}

function backoffMs(attempt: number, retryAfter: number | null): number {
  if (retryAfter != null) return Math.min(retryAfter, MAX_RETRY_AFTER_SECONDS) * 1000;
  return 500 * 2 ** attempt + Math.random() * 250;
}

function pathSegment(value: string): string {
  return encodeURIComponent(value);
}

function compact<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function localError(code: string, message: string, extra: { jobId?: string } = {}): YouTubeTranscriptError {
  return new YouTubeTranscriptError({ status: 0, code, message, jobId: extra.jobId ?? null });
}

class HttpTransport implements Transport {
  readonly sleep: (ms: number) => Promise<void>;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  constructor(options: ClientOptions) {
    const apiKey = options.apiKey || readEnv("YTT_API_KEY");
    if (!apiKey) {
      throw localError(
        "API_KEY_REQUIRED",
        "No API key. Pass { apiKey } or set the YTT_API_KEY environment variable.",
      );
    }
    this.apiKey = apiKey;
    this.baseUrl = (options.baseUrl || readEnv("YTT_BASE_URL") || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = (options.timeout ?? 60) * 1000;
    this.maxRetries = Math.max(0, options.maxRetries ?? 2);
    const fetchImpl = options.fetch ?? (globalThis as { fetch?: typeof fetch }).fetch;
    if (typeof fetchImpl !== "function") {
      throw localError("INVALID_REQUEST", "No global fetch found. Use Node 18+ or pass { fetch }.");
    }
    this.fetchImpl = (input, init) => fetchImpl(input, init);
    this.sleep = options.sleep ?? defaultSleep;
  }

  async request<T>(spec: RequestSpec): Promise<T> {
    const maxAttempts = spec.retry ? this.maxRetries + 1 : 1;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once<T>(spec);
      } catch (error) {
        if (
          !(error instanceof YouTubeTranscriptError) ||
          !error.retryable ||
          attempt + 1 >= maxAttempts
        ) {
          throw error;
        }
        await this.sleep(backoffMs(attempt, error.retryAfter));
      }
    }
  }

  private buildUrl(path: string, query?: Query): string {
    let url = this.baseUrl + path;
    if (query) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) params.set(key, String(value));
      }
      const qs = params.toString();
      if (qs) url += `?${qs}`;
    }
    return url;
  }

  private async once<T>(spec: RequestSpec): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "User-Agent": USER_AGENT,
      Accept: "application/json",
      ...spec.headers,
    };
    let body: string | undefined;
    if (spec.body !== undefined) {
      body = JSON.stringify(spec.body);
      headers["Content-Type"] = "application/json";
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      let response: Response;
      try {
        response = await this.fetchImpl(this.buildUrl(spec.path, spec.query), {
          method: spec.method,
          headers,
          body,
          signal: controller.signal,
        });
      } catch (cause) {
        throw this.transportError(cause, timedOut);
      }

      const requestId = response.headers.get("x-request-id");
      if (!response.ok) {
        let text = "";
        try {
          text = await response.text();
        } catch (cause) {
          throw this.transportError(cause, timedOut);
        }
        throw this.httpError(response, text, requestId);
      }

      const type = spec.responseType ?? "json";
      try {
        if (type === "bytes") return new Uint8Array(await response.arrayBuffer()) as T;
        const text = await response.text();
        if (type === "text") return text as T;
        try {
          return JSON.parse(text) as T;
        } catch {
          throw new YouTubeTranscriptError({
            status: response.status,
            code: "INVALID_RESPONSE",
            message: "The server answered with a body that is not valid JSON.",
            requestId,
          });
        }
      } catch (cause) {
        if (cause instanceof YouTubeTranscriptError) throw cause;
        throw this.transportError(cause, timedOut);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private transportError(cause: unknown, timedOut: boolean): YouTubeTranscriptError {
    if (timedOut) {
      return localError("TIMEOUT", `The request timed out after ${this.timeoutMs / 1000}s.`);
    }
    const detail = cause instanceof Error ? cause.message : String(cause);
    return localError("NETWORK_ERROR", `Network error: ${detail}`);
  }

  private httpError(response: Response, text: string, requestId: string | null): YouTubeTranscriptError {
    const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
    let code = `HTTP_${response.status}`;
    let message = text.trim().slice(0, 300) || response.statusText || `HTTP ${response.status}`;
    let details: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(text) as { error?: unknown };
      const err = parsed?.error;
      if (err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string") {
        details = err as Record<string, unknown>;
        code = (err as { code: string }).code;
        const m = (err as { message?: unknown }).message;
        message = typeof m === "string" && m ? m : code;
      }
    } catch {
      // not JSON: keep the HTTP_<status> fallback
    }
    return new YouTubeTranscriptError({
      status: response.status,
      code,
      message,
      requestId,
      retryAfter,
      details,
    });
  }
}

/** Polls `fn` until it returns a value or the deadline passes. Handles 429 by waiting `Retry-After`. */
async function pollUntil<T>(
  transport: Transport,
  opts: { deadline: number; intervalMs: number; jobId?: string; what: string },
  fn: () => Promise<T | undefined>,
): Promise<T> {
  for (;;) {
    const remaining = opts.deadline - Date.now();
    if (remaining <= 0) {
      throw localError("TIMEOUT", `Timed out waiting for ${opts.what}.`, { jobId: opts.jobId });
    }
    await transport.sleep(Math.min(opts.intervalMs, remaining));
    try {
      const value = await fn();
      if (value !== undefined) return value;
    } catch (error) {
      if (error instanceof YouTubeTranscriptError && error.status === 429) {
        const wait = Math.min(error.retryAfter ?? opts.intervalMs / 1000, MAX_RETRY_AFTER_SECONDS) * 1000;
        if (Date.now() + wait > opts.deadline) {
          throw localError("TIMEOUT", `Timed out waiting for ${opts.what}.`, { jobId: opts.jobId });
        }
        await transport.sleep(wait);
        continue;
      }
      throw error;
    }
  }
}

function transcriptBody(video: string, options: TranscriptSubmitOptions, waitMs: number | undefined) {
  return compact({
    url: video,
    waitMs,
    language: options.language,
    format: options.format,
    includeTimestamp: options.includeTimestamp,
    sendMetadata: options.sendMetadata,
    confirmCredits: options.confirmCredits,
  });
}

function failedJobError(job: TranscriptJob): YouTubeTranscriptError {
  const err = job.error ?? {};
  return new YouTubeTranscriptError({
    status: 0,
    code: typeof err.code === "string" && err.code ? err.code : "TRANSCRIPT_FAILED",
    message: typeof err.message === "string" && err.message ? err.message : "The transcript job failed.",
    details: job.error ?? null,
    jobId: job.jobId,
  });
}

export class TranscriptsApi {
  constructor(private readonly transport: Transport) {}

  /**
   * Get a transcript. Waits for it: answers directly when the server is fast,
   * otherwise polls the job every `pollInterval` seconds until `timeout`.
   * Sends one `Idempotency-Key`, reused on every automatic retry.
   */
  async get(video: string, options: TranscriptGetOptions = {}): Promise<TranscriptResult> {
    const timeoutMs = (options.timeout ?? 300) * 1000;
    const intervalMs = (options.pollInterval ?? 2) * 1000;
    const deadline = Date.now() + timeoutMs;

    const first = await this.transport.request<TranscriptResult | TranscriptJob>({
      method: "POST",
      path: "/v1/transcript",
      body: transcriptBody(video, options, 10000),
      headers: { "Idempotency-Key": uuidV4() },
      retry: true,
    });
    if (first.status === "success") return first as TranscriptResult;
    if (first.status === "failed") throw failedJobError(first as TranscriptJob);

    const jobId = (first as TranscriptJob).jobId;
    if (!jobId) {
      throw localError("INVALID_RESPONSE", "The server answered 202 without a jobId.");
    }
    return pollUntil<TranscriptResult>(
      this.transport,
      { deadline, intervalMs, jobId, what: `transcript job ${jobId}` },
      async () => {
        const job = await this.job(jobId);
        if (job.status === "success") return job as TranscriptResult;
        if (job.status === "failed") throw failedJobError(job as TranscriptJob);
        return undefined;
      },
    );
  }

  /**
   * Send the request once and return the first answer as is: a finished
   * transcript (`status: "success"`) or a job (`status: "pending" | "processing"`).
   */
  submit(video: string, options: TranscriptSubmitOptions = {}): Promise<TranscriptResult | TranscriptJob> {
    return this.transport.request<TranscriptResult | TranscriptJob>({
      method: "POST",
      path: "/v1/transcript",
      body: transcriptBody(video, options, options.waitMs),
      headers: { "Idempotency-Key": uuidV4() },
      retry: true,
    });
  }

  /** Read a job. Returns the finished transcript once `status` is `success`. */
  job(jobId: string): Promise<TranscriptResult | TranscriptJob> {
    return this.transport.request({
      method: "GET",
      path: `/v1/transcript/job/${pathSegment(jobId)}`,
      retry: true,
    });
  }

  /** Video details and caption languages. Free. */
  info(video: string): Promise<VideoInfo> {
    return this.transport.request({
      method: "GET",
      path: "/v1/transcript/info",
      query: { url: video },
      retry: true,
    });
  }

  /** List the transcripts in your library. */
  list(options: ListOptions = {}): Promise<TranscriptList> {
    return this.transport.request({
      method: "GET",
      path: "/v1/library/transcripts",
      query: {
        q: options.q,
        lang: options.lang,
        sort: options.sort,
        page: options.page,
        pageSize: options.pageSize,
      },
      retry: true,
    });
  }

  /** Download a saved transcript as text (`txt`, `srt`, `vtt`, `json`, `md`). */
  download(videoId: string, options: DownloadOptions = {}): Promise<string> {
    return this.transport.request({
      method: "GET",
      path: `/v1/library/transcripts/youtube/${pathSegment(videoId)}/download`,
      query: { format: options.format ?? "txt", language: options.language },
      retry: true,
      responseType: "text",
    });
  }

  /** Remove a transcript from your library. */
  delete(videoId: string, options: DeleteTranscriptOptions = {}): Promise<Removed> {
    return this.transport.request({
      method: "DELETE",
      path: `/v1/library/transcripts/youtube/${pathSegment(videoId)}`,
      query: { language: options.language },
      retry: true,
    });
  }
}

export class BatchesApi {
  constructor(private readonly transport: Transport) {}

  /**
   * Create a batch from exactly one of `items`, `playlist` or `channel`.
   * Never retried automatically (a retry could be charged twice).
   */
  async create(options: BatchCreateOptions): Promise<Batch> {
    const given = [options.items, options.playlist, options.channel].filter((v) => v !== undefined).length;
    if (given !== 1) {
      throw localError("INVALID_REQUEST", "Pass exactly one of items, playlist or channel.");
    }
    if (options.items !== undefined && options.items.length === 0) {
      throw localError("INVALID_REQUEST", "items must contain at least one video.");
    }
    const res = await this.transport.request<{ batch: Batch }>({
      method: "POST",
      path: "/v1/batch",
      body: compact({
        items: options.items?.map((url) => ({ url })),
        playlist: options.playlist,
        channel: options.channel,
        language: options.language,
        limit: options.limit,
        name: options.name,
      }),
      retry: false,
    });
    return res.batch;
  }

  /** A batch and one page of its videos. */
  get(batchId: string, options: BatchGetOptions = {}): Promise<BatchPage> {
    return this.transport.request({
      method: "GET",
      path: `/v1/batch/${pathSegment(batchId)}`,
      query: { maxResults: options.maxResults, pageToken: options.pageToken },
      retry: true,
    });
  }

  /** Poll until the batch is `completed` or `failed`; returns the last `get` result. */
  async wait(batchId: string, options: BatchWaitOptions = {}): Promise<BatchPage> {
    const deadline = Date.now() + (options.timeout ?? 1800) * 1000;
    const intervalMs = (options.pollInterval ?? 3) * 1000;
    return pollUntil<BatchPage>(
      this.transport,
      { deadline, intervalMs, what: `batch ${batchId}` },
      async () => {
        const page = await this.get(batchId);
        const status = page.batch?.status;
        return status === "completed" || status === "failed" ? page : undefined;
      },
    );
  }

  /** Download the batch as bytes (a zip by default). */
  export(batchId: string, options: BatchExportOptions = {}): Promise<Uint8Array> {
    return this.transport.request({
      method: "GET",
      path: `/v1/batch/${pathSegment(batchId)}/export`,
      query: {
        format: options.format ?? "zip",
        files: options.files,
        timestamps: options.timestamps === undefined ? undefined : String(options.timestamps),
      },
      retry: true,
      responseType: "bytes",
    });
  }

  /** Retry the failed videos of a finished batch. Never retried automatically. */
  retry(batchId: string): Promise<BatchRetryResult> {
    return this.transport.request({
      method: "POST",
      path: `/v1/batch/${pathSegment(batchId)}/retry`,
      retry: false,
    });
  }

  /** Delete a batch. */
  delete(batchId: string): Promise<Removed> {
    return this.transport.request({
      method: "DELETE",
      path: `/v1/library/batches/${pathSegment(batchId)}`,
      retry: true,
    });
  }
}

export class AccountApi {
  constructor(private readonly transport: Transport) {}

  /** Your credits and limits. */
  usage(): Promise<Usage> {
    return this.transport.request({ method: "GET", path: "/v1/usage", retry: true });
  }
}

export class YouTubeTranscript {
  readonly transcripts: TranscriptsApi;
  readonly batches: BatchesApi;
  readonly account: AccountApi;

  /** Throws `YouTubeTranscriptError` (`API_KEY_REQUIRED`) when no API key is available. */
  constructor(options: ClientOptions = {}) {
    const transport = new HttpTransport(options);
    this.transcripts = new TranscriptsApi(transport);
    this.batches = new BatchesApi(transport);
    this.account = new AccountApi(transport);
  }
}
