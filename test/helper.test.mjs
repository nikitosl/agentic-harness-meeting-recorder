import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { startRecording } from "../src/helper.mjs";

const FAKE = new URL("./fixtures/fake-helper.mjs", import.meta.url).pathname;
const run = (mode, extra = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "rec-"));
  const recording = startRecording({
    binary: process.execPath,
    args: [FAKE],
    dir,
    env: { ...process.env, FAKE_HELPER_MODE: mode },
    ...extra,
  });
  return { dir, recording };
};

test("starts the helper with both channel files and stops it on request", async () => {
  const { dir, recording } = run("ok");
  assert.deepEqual(await recording.started, { channels: ["mic", "system"] });
  const result = await recording.stop();
  assert.equal(result.ok, true);
  assert.deepEqual(result.frames, { mic: 100, system: 100 });
  assert.equal(readFileSync(join(dir, "mic.m4a"), "utf8"), "mic-audio");
  assert.equal(readFileSync(join(dir, "system.m4a"), "utf8"), "system-audio");
  rmSync(dir, { recursive: true });
});

test("reports the helper's error when it cannot start", async () => {
  const { dir, recording } = run("fail");
  await assert.rejects(recording.started, /System audio permission denied/);
  rmSync(dir, { recursive: true });
});

test("reports a helper that exits without saying why", async () => {
  const { dir, recording } = run("silent-exit");
  await assert.rejects(recording.started, /code 3/);
  rmSync(dir, { recursive: true });
});

test("kills a helper that does not stop in time", async () => {
  const { dir, recording } = run("ignore-stop", { stopTimeoutMs: 200 });
  await recording.started;
  const startedAt = Date.now();
  await recording.stop();
  assert.ok(Date.now() - startedAt < 3000);
  rmSync(dir, { recursive: true });
});

test("calls onExit when the helper dies during a recording", async () => {
  const { dir, recording } = run("ok");
  await recording.started;
  const exited = new Promise((resolve) => recording.onExit(resolve));
  recording.process.kill("SIGKILL");
  const info = await exited;
  assert.equal(info.expected, false);
  rmSync(dir, { recursive: true });
});

test("reports audio that could not be written as a failed recording", async () => {
  const { dir, recording } = run("write-errors");
  await recording.started;
  const result = await recording.stop();
  assert.equal(result.ok, false);
  assert.match(result.error, /12/);
  assert.match(result.error, /mic/);
  rmSync(dir, { recursive: true });
});

test("stop() resolves even when the helper could not be started at all", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rec-"));
  const recording = startRecording({ binary: "/definitely/missing/helper", dir, stopTimeoutMs: 50 });
  await assert.rejects(recording.started, /ENOENT/);
  const result = await recording.stop();
  assert.equal(result.ok, false);
  assert.match(result.error, /ENOENT/);
  rmSync(dir, { recursive: true });
});

test("onExit registered after the helper exited is still called", async () => {
  const { dir, recording } = run("start-and-exit");
  await recording.started;
  await new Promise((resolve) => setTimeout(resolve, 200));
  const info = await new Promise((resolve) => recording.onExit(resolve));
  assert.equal(info.expected, false);
  assert.equal(info.ok, false);
  assert.match(info.error, /unexpectedly/);
  rmSync(dir, { recursive: true });
});

test("stop() works when the helper has closed its stdin", async () => {
  const { dir, recording } = run("close-stdin");
  await recording.started;
  await new Promise((resolve) => setTimeout(resolve, 100));
  const result = await recording.stop();
  assert.equal(result.ok, true);
  rmSync(dir, { recursive: true });
});

test("keeps the final statistics even when the exit comes before the last line", async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.pid = 1;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => true;
  const recording = startRecording({ dir: "/tmp/x", spawn: () => child });
  child.stdout.write('{"event":"started","channels":["mic"]}\n');
  await recording.started;
  const stopped = recording.stop();
  child.emit("exit", 3, null);
  setImmediate(() => {
    child.stdout.end('{"event":"stopped","frames":{"mic":9},"writeErrors":{"mic":2}}\n');
    setImmediate(() => child.emit("close", 3, null));
  });
  const result = await stopped;
  assert.deepEqual(result.frames, { mic: 9 });
  assert.equal(result.ok, false);
  assert.match(result.error, /mic 2 times/);
});

test("an exit before stop() stays unexpected even if stop() comes before close", async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.pid = 1;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => true;
  const recording = startRecording({ dir: "/tmp/x", spawn: () => child });
  child.stdout.write('{"event":"started","channels":["mic"]}\n');
  await recording.started;
  child.emit("exit", 0, null);
  const stopped = recording.stop();
  child.stdout.end();
  setImmediate(() => child.emit("close", 0, null));
  const result = await stopped;
  assert.equal(result.expected, false);
  assert.equal(result.ok, false);
});

test("live on makes the helper cut chunks into live-chunks, and each chunk reaches onChunk", async () => {
  const { dir, recording } = run("ok");
  await recording.started;
  const chunks = [];
  const got = new Promise((resolve) => recording.onChunk((chunk) => { chunks.push(chunk); resolve(); }));
  recording.setLive(true);
  await got;
  assert.deepEqual(chunks, [
    { channel: "system", file: join(dir, "live-chunks", "system-1.wav"), start: 0, end: 3 },
  ]);
  recording.setLive(false);
  await recording.stop();
  rmSync(dir, { recursive: true });
});
