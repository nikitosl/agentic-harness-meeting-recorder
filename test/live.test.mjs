import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMeeting } from "../src/store.mjs";
import { MAX_WAITING, createLiveTranscript } from "../src/live.mjs";

const SYNC = {
  occurrenceId: "sync",
  title: "Sync",
  start: new Date("2026-12-16T08:00:00Z"),
  end: new Date("2026-12-16T08:45:00Z"),
  zoomUrl: "https://zoom.us/j/1",
};

const json = (path) => JSON.parse(readFileSync(path, "utf8"));

function setup(answers) {
  const root = mkdtempSync(join(tmpdir(), "meetings-"));
  const { id, dir } = createMeeting(root, SYNC, { now: new Date(), timeZone: "UTC" });
  const chunks = join(dir, "live-chunks");
  mkdirSync(chunks);
  const calls = [];
  /** A speech server that answers per uploaded chunk name, in order. */
  const fetch = async (url, init) => {
    const name = init.body.get("file").name;
    calls.push({ url, name });
    const answer = answers[name];
    if (answer instanceof Error) return new Response(answer.message, { status: 500 });
    return new Response(JSON.stringify({ segments: answer }));
  };
  const live = createLiveTranscript({ root, id, whisperUrl: "http://127.0.0.1:8178/v1", fetch });
  /** A chunk file the helper would have written. */
  const chunk = (name, channel, start, end) => {
    const file = join(chunks, name);
    writeFileSync(file, "wav");
    return { channel, file, start, end };
  };
  return { root, id, dir, chunks, live, chunk, calls };
}

test("transcribes chunks as they come and keeps live-transcript.json in recording time", async () => {
  const { root, dir, live, chunk, calls } = setup({
    "system-1.wav": [{ start: 0.5, end: 3, text: "Начнём?" }],
    "mic-1.wav": [{ start: 0, end: 2, text: "Да, давайте." }],
  });
  const first = chunk("system-1.wav", "system", 10, 13);
  live.add(first);
  live.add(chunk("mic-1.wav", "mic", 14, 16));
  await live.idle();

  assert.deepEqual(calls.map((c) => c.name), ["system-1.wav", "mic-1.wav"]);
  assert.equal(calls[0].url, "http://127.0.0.1:8178/v1/audio/transcriptions");
  assert.deepEqual(json(join(dir, "live-transcript.json")), [
    { start: 10.5, end: 13, speaker: "them", text: "Начнём?" },
    { start: 14, end: 16, speaker: "me", text: "Да, давайте." },
  ]);
  assert.equal(existsSync(first.file), false, "a transcribed chunk is deleted");
  assert.deepEqual(json(join(dir, "meeting.json")).recording.live, { state: "listening", error: null });
  rmSync(root, { recursive: true });
});

test("drops the call heard through the speakers from the microphone, even when the call chunk comes later", async () => {
  const { root, dir, live, chunk } = setup({
    "mic-1.wav": [{ start: 0, end: 4, text: "Давайте обсудим план на неделю" }],
    "system-1.wav": [{ start: 0, end: 4, text: "Давайте обсудим план на неделю" }],
  });
  live.add(chunk("mic-1.wav", "mic", 20, 24));
  live.add(chunk("system-1.wav", "system", 20, 24));
  await live.idle();
  assert.deepEqual(json(join(dir, "live-transcript.json")), [
    { start: 20, end: 24, speaker: "them", text: "Давайте обсудим план на неделю" },
  ]);
  rmSync(root, { recursive: true });
});

test("leaves out what Whisper hears in silence", async () => {
  const { root, dir, live, chunk } = setup({
    "system-1.wav": [{ start: 0, end: 2, text: "Продолжение следует..." }],
  });
  live.add(chunk("system-1.wav", "system", 0, 2));
  await live.idle();
  assert.deepEqual(json(join(dir, "live-transcript.json")), []);
  rmSync(root, { recursive: true });
});

test("a speech server that does not answer pauses the live transcript until it answers again", async () => {
  const { root, dir, live, chunk } = setup({
    "system-1.wav": new Error("model not loaded"),
    "system-2.wav": [{ start: 0, end: 1, text: "Снова слышно" }],
  });
  const failed = chunk("system-1.wav", "system", 0, 3);
  live.add(failed);
  await live.idle();
  const paused = json(join(dir, "meeting.json")).recording.live;
  assert.equal(paused.state, "paused");
  assert.match(paused.error, /500/);
  assert.equal(existsSync(failed.file), false, "a chunk that failed is not kept");

  live.add(chunk("system-2.wav", "system", 5, 6));
  await live.idle();
  assert.deepEqual(json(join(dir, "meeting.json")).recording.live, { state: "listening", error: null });
  assert.deepEqual(json(join(dir, "live-transcript.json")), [
    { start: 5, end: 6, speaker: "them", text: "Снова слышно" },
  ]);
  rmSync(root, { recursive: true });
});

test("stop cancels the chunk in flight, drops the rest and removes the chunk folder", async () => {
  const { root, dir, chunks, live, chunk, calls } = setup({
    "system-1.wav": [{ start: 0, end: 1, text: "Первый" }],
    "system-2.wav": [{ start: 0, end: 1, text: "Второй" }],
  });
  live.add(chunk("system-1.wav", "system", 0, 1));
  live.add(chunk("system-2.wav", "system", 1, 2));
  await live.stop();
  // The helper may still report a chunk after stop; its folder is gone.
  live.add({ channel: "system", file: join(chunks, "system-3.wav"), start: 2, end: 3 });
  await live.idle();

  assert.deepEqual(calls.map((c) => c.name), ["system-1.wav"]);
  assert.equal(existsSync(join(dir, "live-transcript.json")), false, "an answer after stop is not written");
  assert.equal(existsSync(chunks), false);
  assert.equal(json(join(dir, "meeting.json")).recording.live, null);
  rmSync(root, { recursive: true });
});

test("turning live off forgets nothing already shown and says it is off", async () => {
  const { root, dir, live, chunk } = setup({
    "system-1.wav": [{ start: 0, end: 1, text: "Было" }],
  });
  live.add(chunk("system-1.wav", "system", 0, 1));
  await live.idle();
  live.setEnabled(false);
  assert.equal(json(join(dir, "meeting.json")).recording.live, null);
  live.setEnabled(true);
  assert.deepEqual(json(join(dir, "meeting.json")).recording.live, { state: "listening", error: null });
  assert.deepEqual(json(join(dir, "live-transcript.json")).map((s) => s.text), ["Было"]);
  rmSync(root, { recursive: true });
});

/** A speech server whose answers wait until the test lets them go; it honours abort. */
function slowServer() {
  const pending = [];
  const fetch = (url, init) =>
    new Promise((resolve, reject) => {
      const name = init.body.get("file").name;
      init.signal?.addEventListener("abort", () => reject(init.signal.reason));
      pending.push({ name, answer: (text) => resolve(new Response(JSON.stringify({ segments: [{ start: 0, end: 1, text }] }))) });
    });
  return { fetch, pending };
}

function slowSetup() {
  const root = mkdtempSync(join(tmpdir(), "meetings-"));
  const { id, dir } = createMeeting(root, SYNC, { now: new Date(), timeZone: "UTC" });
  const chunks = join(dir, "live-chunks");
  mkdirSync(chunks);
  const server = slowServer();
  const live = createLiveTranscript({ root, id, fetch: server.fetch });
  const chunk = (n) => {
    const file = join(chunks, `system-${n}.wav`);
    writeFileSync(file, "wav");
    return { channel: "system", file, start: n, end: n + 1 };
  };
  return { root, dir, chunks, live, chunk, server };
}

test("turning live off while a chunk is with the server keeps it off and drops the waiting chunks", async () => {
  const { root, dir, live, chunk, server } = slowSetup();
  live.setEnabled(true);
  live.add(chunk(1));
  const waiting = chunk(2);
  live.add(waiting);
  await new Promise((r) => setImmediate(r));
  live.setEnabled(false);
  server.pending[0]?.answer("Поздний ответ");
  await live.idle();
  assert.equal(json(join(dir, "meeting.json")).recording.live, null);
  assert.deepEqual(server.pending.map((p) => p.name), ["system-1.wav"], "the waiting chunk is not sent");
  assert.equal(existsSync(waiting.file), false);
  rmSync(root, { recursive: true });
});

test("a server that hangs does not let chunks pile up, and stop does not wait for it", async () => {
  const { root, chunks, live, chunk, server } = slowSetup();
  live.setEnabled(true);
  for (let n = 1; n <= 10; n += 1) live.add(chunk(n));
  await new Promise((r) => setImmediate(r));
  assert.equal(server.pending.length, 1);
  assert.ok(readdirSync(chunks).length <= 1 + MAX_WAITING, "old waiting chunks are dropped");
  const startedAt = Date.now();
  await live.stop();
  assert.ok(Date.now() - startedAt < 1000, "stop aborts the request in flight");
  assert.equal(existsSync(chunks), false);
  rmSync(root, { recursive: true });
});
