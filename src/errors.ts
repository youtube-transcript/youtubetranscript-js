export interface YouTubeTranscriptErrorInit {
  status: number;
  code: string;
  message: string;
  requestId?: string | null;
  retryAfter?: number | null;
  details?: Record<string, unknown> | null;
  jobId?: string | null;
}

/**
 * The only error type this SDK throws. Server errors, network errors,
 * timeouts and local validation errors all use it.
 */
export class YouTubeTranscriptError extends Error {
  /** HTTP status; `0` for local errors (network, timeout, validation). */
  readonly status: number;
  /** Server `error.code`, or `HTTP_<status>`, `NETWORK_ERROR`, `TIMEOUT`, `API_KEY_REQUIRED`, `INVALID_REQUEST`. */
  readonly code: string;
  /** Value of the `X-Request-Id` response header, if any. */
  readonly requestId: string | null;
  /** Seconds from the `Retry-After` header, if any. */
  readonly retryAfter: number | null;
  /** The server's `error` object as sent (`availableLanguages`, `creditsRequired`, ...). */
  readonly details: Record<string, unknown> | null;
  /** Set on `TIMEOUT` errors raised while waiting for a job. */
  readonly jobId: string | null;

  constructor(init: YouTubeTranscriptErrorInit) {
    super(init.message);
    this.name = "YouTubeTranscriptError";
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId ?? null;
    this.retryAfter = init.retryAfter ?? null;
    this.details = init.details ?? null;
    this.jobId = init.jobId ?? null;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  /** True for 429, 5xx and `NETWORK_ERROR`. */
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500 || this.code === "NETWORK_ERROR";
  }
}
