// End-to-end check against a real API. Needs a built package (`npm run build`).
//   YTT_API_KEY=ytt_... node examples/e2e.mjs
import assert from "node:assert/strict";
import { YouTubeTranscript, YouTubeTranscriptError } from "../dist/index.mjs";

const VIDEO = "jNQXAC9IVRw";
let step = "start";

async function run(name, fn) {
  step = name;
  await fn();
  console.log(`ok ${name}`);
}

try {
  const client = new YouTubeTranscript();

  await run("1 account.usage", async () => {
    const usage = await client.account.usage();
    assert.equal(typeof usage.credits.available, "number");
  });

  await run("2 transcripts.info", async () => {
    const info = await client.transcripts.info(`https://www.youtube.com/watch?v=${VIDEO}`);
    assert.ok(info.title);
  });

  await run("3 transcripts.get (json)", async () => {
    const result = await client.transcripts.get(VIDEO);
    assert.equal(result.status, "success");
    assert.ok(result.transcript.segments.length > 0);
    assert.equal(typeof result.transcript.segments[0].start, "number");
  });

  await run("4 transcripts.get (text)", async () => {
    const result = await client.transcripts.get(`https://youtu.be/${VIDEO}`, { format: "text" });
    assert.ok(result.text && result.text.length > 0);
  });

  await run("5 transcripts.download", async () => {
    const srt = await client.transcripts.download(VIDEO, { format: "srt" });
    assert.ok(srt.includes("-->"));
    const vtt = await client.transcripts.download(VIDEO, { format: "vtt" });
    assert.ok(vtt.startsWith("WEBVTT"));
  });

  await run("6 transcripts.list", async () => {
    const page = await client.transcripts.list({ pageSize: 5 });
    assert.ok(Array.isArray(page.transcripts));
    assert.ok(page.total >= 1);
  });

  await run("7 batches create/wait/export/delete", async () => {
    const batch = await client.batches.create({
      items: [`https://www.youtube.com/watch?v=${VIDEO}`, "https://youtu.be/9bZkp7q19f0"],
    });
    try {
      const done = await client.batches.wait(batch.id);
      assert.equal(done.batch.status, "completed");
      const zip = await client.batches.export(batch.id);
      assert.equal(String.fromCharCode(zip[0], zip[1]), "PK");
    } finally {
      const removed = await client.batches.delete(batch.id);
      assert.equal(removed.removed, true);
    }
  });

  await run("8 errors", async () => {
    await assert.rejects(client.transcripts.get("https://www.youtube.com/watch?v=xxxxxxxxxxx"), (error) => {
      assert.ok(error instanceof YouTubeTranscriptError);
      assert.equal(error.code, "INVALID_VIDEO");
      assert.equal(error.status, 400);
      assert.ok(error.requestId);
      return true;
    });
    const bad = new YouTubeTranscript({ apiKey: `ytt_${"A".repeat(43)}` });
    await assert.rejects(bad.account.usage(), (error) => {
      assert.ok(error instanceof YouTubeTranscriptError);
      assert.equal(error.code, "INVALID_API_KEY");
      assert.equal(error.status, 401);
      return true;
    });
  });

  await run("9 API_KEY_REQUIRED", async () => {
    const saved = process.env.YTT_API_KEY;
    delete process.env.YTT_API_KEY;
    try {
      assert.throws(
        () => new YouTubeTranscript(),
        (error) => error instanceof YouTubeTranscriptError && error.code === "API_KEY_REQUIRED",
      );
    } finally {
      if (saved !== undefined) process.env.YTT_API_KEY = saved;
    }
  });
} catch (error) {
  console.error(`FAILED at step "${step}":`, error instanceof Error ? error.message : error);
  process.exit(1);
}
