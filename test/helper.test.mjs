import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  await recording.stop();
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
  await assert.rejects(recording.started, /exited with code 3/);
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
