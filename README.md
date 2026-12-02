# youtubetranscript-net

TypeScript / JavaScript SDK for the [YouTubeTranscript.net API](https://youtubetranscript.net/docs/api): get YouTube transcripts with timestamps, run batches, and manage your library.

- Zero runtime dependencies. Uses the global `fetch` (Node 18+, Bun, Deno).
- ESM, CommonJS and TypeScript types included.
- Automatic, idempotent retries. Errors are one class with a stable `code`.

## Install

```sh
npm install youtubetranscript-net
```

Create an API key at <https://youtubetranscript.net/account/api-keys>. Requests spend the same credits as the website.

## Quick start

```ts
import { YouTubeTranscript } from "youtubetranscript-net";

const client = new YouTubeTranscript({ apiKey: "ytt_..." }); // or set YTT_API_KEY

const result = await client.transcripts.get("https://www.youtube.com/watch?v=jNQXAC9IVRw");
for (const segment of result.transcript!.segments) {
  console.log(segment.start, segment.text);
}
```

CommonJS works too: `const { YouTubeTranscript } = require("youtubetranscript-net");`.

## Client options

All optional.

| Option | Default | Meaning |
|---|---|---|
| `apiKey` | `YTT_API_KEY` env var | Sent as `Authorization: Bearer <key>`. If neither is set, the constructor throws `API_KEY_REQUIRED` (no request is made). |
| `baseUrl` | `YTT_BASE_URL` env var, then `https://api.youtubetranscript.net` | Trailing `/` is removed. |
| `timeout` | `60` | Seconds for one HTTP request. |
| `maxRetries` | `2` | Automatic retries, see [Retries](#retries). |
| `fetch` | global `fetch` | A custom `fetch` implementation. |

All durations in this SDK (`timeout`, `pollInterval`) are in **seconds**, except `waitMs`, which is the server's own parameter in milliseconds.

`video` arguments accept a watch link, a `youtu.be` link, a Shorts link, or an 11-character video id. The SDK passes them to the server unchanged.

## Methods

Every method returns a promise. Optional parameters go in an options object.

### `client.transcripts`

| Method | Does |
|---|---|
| `get(video, options?)` | Get a transcript and wait for it. `POST /v1/transcript`, then polls `GET /v1/transcript/job/{jobId}` while the server answers 202. Returns a `TranscriptResult`. |
| `submit(video, options?)` | Send the request once and return the first answer as is: a finished result (`status: "success"`) or a job (`status: "pending" \| "processing"`, with `jobId`). |
| `job(jobId)` | Read a job. Returns the finished transcript once `status` is `success`. |
| `info(video)` | Video details and caption languages. Free. |
| `list(options?)` | Your library: `{ transcripts, total, page, pageSize, langs }`. |
| `download(videoId, options?)` | A saved transcript as a string (`txt`, `srt`, `vtt`, `json`, `md`). |
| `delete(videoId, options?)` | Remove a transcript from your library. Returns `{ removed: true }`. |

Options:

- `get` / `submit`: `language` (e.g. `"en"`, `"en,auto"`, `"asr"`), `format` (`"json"` or `"text"`), `includeTimestamp`, `sendMetadata`, `confirmCredits`.
- `get` only: `timeout` (seconds, default `300`), `pollInterval` (seconds, default `2`).
- `submit` only: `waitMs` (0–10000).
- `list`: `q`, `lang`, `sort` (`"recent" | "oldest" | "title"`), `page`, `pageSize`.
- `download`: `format` (default `"txt"`), `language`.
- `delete`: `language`.

```ts
// Plain text with [m:ss] prefixes
const { text } = await client.transcripts.get("jNQXAC9IVRw", { format: "text" });

// Submit now, poll yourself
const first = await client.transcripts.submit("jNQXAC9IVRw", { waitMs: 0 });
if (first.status === "pending" || first.status === "processing") {
  const later = await client.transcripts.job(first.jobId);
}

// Files
const srt = await client.transcripts.download("jNQXAC9IVRw", { format: "srt" });
```

A video that costs more than 10 credits answers `CREDITS_CONFIRMATION_REQUIRED` (409) first; call again with `confirmCredits: true` to accept the cost.

`get` sends an `Idempotency-Key` (a fresh UUID v4 per call) so a retried request never starts or charges twice. `get` throws `TIMEOUT` (with `error.jobId`) if the job is not done within `timeout` seconds, and throws the job's error code (or `TRANSCRIPT_FAILED`) if the job fails.

### `client.batches`

Batches need a bought credit pack.

| Method | Does |
|---|---|
| `create({ items \| playlist \| channel, language?, limit?, name? })` | Start a batch. Exactly one of `items` (array of links), `playlist`, `channel`; otherwise throws `INVALID_REQUEST` locally. Returns the `Batch`. |
| `get(batchId, options?)` | `{ batch, items, nextPageToken? }`. Options: `maxResults`, `pageToken`. |
| `wait(batchId, options?)` | Polls `get` until `batch.status` is `completed` or `failed`; returns the last `get` result. Options: `timeout` (default `1800`), `pollInterval` (default `3`). Throws `TIMEOUT`. |
| `export(batchId, options?)` | The files as a `Uint8Array` (zip by default). Options: `format`, `files`, `timestamps`. |
| `retry(batchId)` | Retry the failed videos of a finished batch: `{ batch, retried, credits }`. |
| `delete(batchId)` | Delete a batch. Returns `{ removed: true }`. |

```ts
const batch = await client.batches.create({
  items: ["https://www.youtube.com/watch?v=jNQXAC9IVRw", "https://youtu.be/9bZkp7q19f0"],
});
const done = await client.batches.wait(batch.id);
const zip = await client.batches.export(batch.id); // Uint8Array
await client.batches.delete(batch.id);
```

### `client.account`

`usage()` returns `{ credits: { balance, freeToday, available, hasPurchased }, batch: { itemsPerJob }, limits }`.

## Response types

Responses are the parsed JSON from the server, typed with TypeScript interfaces (`TranscriptResult`, `Transcript`, `Segment`, `Batch`, `BatchPage`, `Usage`, ...). Fields the SDK does not model are still on the object, so nothing is lost when the API adds fields.

## Error handling

Every failure is a `YouTubeTranscriptError`:

```ts
import { YouTubeTranscript, YouTubeTranscriptError } from "youtubetranscript-net";

try {
  await client.transcripts.get("https://www.youtube.com/watch?v=xxxxxxxxxxx");
} catch (error) {
  if (error instanceof YouTubeTranscriptError) {
    console.log(error.status, error.code, error.message, error.requestId);
  }
}
```

| Field | Meaning |
|---|---|
| `status` | HTTP status. `0` for errors raised locally (network, timeout, validation). |
| `code` | The server's `error.code` (`INVALID_VIDEO`, `INVALID_API_KEY`, `NO_TRANSCRIPT`, `INSUFFICIENT_CREDITS`, `RATE_LIMITED`, ...). `HTTP_<status>` for a non-JSON response; `NETWORK_ERROR`, `TIMEOUT`, `API_KEY_REQUIRED`, `INVALID_REQUEST` are raised by the SDK. |
| `message` | Human-readable message. |
| `requestId` | The `X-Request-Id` response header. Include it when contacting support. |
| `retryAfter` | Seconds from the `Retry-After` header, or `null`. |
| `details` | The server's `error` object as sent (e.g. `availableLanguages`, `creditsRequired`). |
| `retryable` | `true` for 429, 5xx and `NETWORK_ERROR`. |
| `jobId` | Set on a `TIMEOUT` raised while waiting for a transcript job. |

## Retries

The SDK retries automatically, up to `maxRetries` times (default 2), only when the error is `retryable` (429, 5xx, network error) and the request is safe to repeat:

- `GET` and `DELETE` requests.
- `POST /v1/transcript` (used by `get` and `submit`), because it carries an `Idempotency-Key`. Every retry reuses the same key, so the server returns the same task instead of starting and charging another.

Not retried: `POST /v1/batch` (`batches.create`) and `POST /v1/batch/{id}/retry` (`batches.retry`), because a repeat could be charged twice. A per-request timeout (`TIMEOUT`) is not retried either.

Wait time: the `Retry-After` header if present (capped at 60 seconds), otherwise 0.5 s × 2^n plus 0–250 ms of jitter.

While `transcripts.get` or `batches.wait` is polling, a 429 is never a failure: the SDK waits for `Retry-After` and keeps polling until the timeout.

## Development

```sh
npm install
npm test            # unit tests, no network
npm run build       # dist/ with ESM, CJS and .d.ts
YTT_API_KEY=ytt_... YTT_BASE_URL=http://127.0.0.1:3461 npm run e2e
```
