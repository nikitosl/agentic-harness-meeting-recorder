import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMeeting } from "../src/store.mjs";
import { transcribeMeeting } from "../src/transcribe-meeting.mjs";

const SYNC = {
  occurrenceId: "sync",
  title: "Sync",
  start: new Date("2026-12-16T08:00:00Z"),
  end: new Date("2026-12-16T08:45:00Z"),
  zoomUrl: "https://zoom.us/j/1",
};

const json = (path) => JSON.parse(readFileSync(path, "utf8"));

function setup(channels) {
  const root = mkdtempSync(join(tmpdir(), "meetings-"));
  const { id, dir } = createMeeting(root, SYNC, { now: new Date(), timeZone: "UTC" });
  for (const [name, body] of Object.entries(channels)) writeFileSync(join(dir, name), body);
  return { root, id, dir };
}

/** A speech server that answers per uploaded file name. */
function server(answers) {
  const calls = [];
  const fetch = async (url, init) => {
    const name = init.body.get("file").name;
    calls.push({ url, name });
    const answer = answers[name];
    if (answer instanceof Error) return new Response(answer.message, { status: 500 });
    return new Response(JSON.stringify({ segments: answer }));
  };
  return { fetch, calls };
}

test("transcribes both channels into transcript.json and marks the meeting done", async () => {
  const { root, id, dir } = setup({ "mic.webm": "m", "system.webm": "s" });
  const { fetch, calls } = server({
    "mic.webm": [{ start: 5, end: 8, text: "Хочу всё в харнесе" }],
    "system.webm": [{ start: 0, end: 4, text: "Начнём?" }],
  });
  await transcribeMeeting(root, id, { whisperUrl: "http://127.0.0.1:8178/v1", fetch });

  assert.deepEqual(calls.map((c) => c.name).sort(), ["mic.webm", "system.webm"]);
  assert.deepEqual(json(join(dir, "transcript.json")), [
    { start: 0, end: 4, speaker: "them", text: "Начнём?" },
    { start: 5, end: 8, speaker: "me", text: "Хочу всё в харнесе" },
  ]);
  const { recording } = json(join(dir, "meeting.json"));
  assert.equal(recording.state, "done");
  assert.equal(recording.error, null);
  rmSync(root, { recursive: true });
});

test("works with only one channel recorded", async () => {
  const { root, id, dir } = setup({ "system.webm": "s" });
  const { fetch } = server({ "system.webm": [{ start: 0, end: 4, text: "Привет" }] });
  await transcribeMeeting(root, id, { whisperUrl: "http://x/v1", fetch });
  assert.deepEqual(json(join(dir, "transcript.json")).map((s) => s.speaker), ["them"]);
  assert.equal(json(join(dir, "meeting.json")).recording.state, "done");
  rmSync(root, { recursive: true });
});

test("marks the meeting failed when no audio was recorded", async () => {
  const { root, id, dir } = setup({});
  const { fetch, calls } = server({});
  await transcribeMeeting(root, id, { whisperUrl: "http://x/v1", fetch });
  assert.equal(calls.length, 0);
  const { recording } = json(join(dir, "meeting.json"));
  assert.equal(recording.state, "failed");
  assert.match(recording.error, /No audio/);
  assert.equal(existsSync(join(dir, "transcript.json")), false);
  rmSync(root, { recursive: true });
});

test("marks the meeting failed with the speech server's error and keeps the audio", async () => {
  const { root, id, dir } = setup({ "mic.webm": "m", "system.webm": "s" });
  const { fetch } = server({ "mic.webm": [], "system.webm": new Error("model not loaded") });
  await transcribeMeeting(root, id, { whisperUrl: "http://x/v1", fetch });
  const { recording } = json(join(dir, "meeting.json"));
  assert.equal(recording.state, "failed");
  assert.match(recording.error, /model not loaded/);
  assert.equal(existsSync(join(dir, "system.webm")), true);
  rmSync(root, { recursive: true });
});

test("an empty channel file counts as not recorded", async () => {
  const { root, id, dir } = setup({ "mic.webm": "", "system.webm": "s" });
  const { fetch, calls } = server({ "system.webm": [{ start: 0, end: 1, text: "Да, начнём" }] });
  await transcribeMeeting(root, id, { whisperUrl: "http://x/v1", fetch });
  assert.deepEqual(calls.map((c) => c.name), ["system.webm"]);
  assert.equal(json(join(dir, "meeting.json")).recording.state, "done");
  rmSync(root, { recursive: true });
});
