import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, readdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearStop,
  createMeeting,
  meetingId,
  readRecorderState,
  readSettings,
  stopRequested,
  updateRecording,
  writeRecorderState,
  ensureRoot,
  writeJsonAtomic,
  writeStatus,
  writeUpcoming,
} from "../src/store.mjs";
import { mkdirSync } from "node:fs";

const fresh = () => mkdtempSync(join(tmpdir(), "meetings-"));
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const SYNC = {
  occurrenceId: "sync-1@google.com/2026-12-16T08:00:00.000Z",
  title: "Синк",
  start: new Date("2026-12-16T08:00:00Z"),
  end: new Date("2026-12-16T08:45:00Z"),
  zoomUrl: "https://zoom.us/j/1",
  location: "",
  description: "Повестка",
  organizer: { name: "N", email: "n@example.com" },
  attendees: [{ name: "O", email: "o@example.com", status: "accepted" }],
  uid: "sync-1@google.com",
};

test("meetingId is local start time plus a stable hash, safe as a folder name", () => {
  const id = meetingId(SYNC, { timeZone: "Europe/Moscow" });
  assert.match(id, /^20261216-1100-[0-9a-f]{8}$/);
  assert.equal(meetingId(SYNC, { timeZone: "Europe/Moscow" }), id);
  assert.notEqual(meetingId({ ...SYNC, occurrenceId: "other" }, { timeZone: "Europe/Moscow" }), id);
});

test("createMeeting writes meeting.json in the recording state", () => {
  const root = fresh();
  const now = new Date("2026-12-16T08:00:30Z");
  const { id, dir } = createMeeting(root, SYNC, { now, timeZone: "Europe/Moscow" });
  const meeting = json(join(dir, "meeting.json"));
  assert.equal(meeting.schema, 1);
  assert.equal(meeting.id, id);
  assert.equal(meeting.title, "Синк");
  assert.equal(meeting.start, "2026-12-16T08:00:00.000Z");
  assert.deepEqual(meeting.attendees, SYNC.attendees);
  assert.deepEqual(meeting.recording, { state: "recording", startedAt: now.toISOString(), stoppedAt: null, error: null });
  assert.equal("uid" in meeting, false);
  rmSync(root, { recursive: true });
});

test("createMeeting keeps a second recording of the same meeting apart", () => {
  const root = fresh();
  const a = createMeeting(root, SYNC, { now: new Date(), timeZone: "UTC" });
  const b = createMeeting(root, SYNC, { now: new Date(), timeZone: "UTC" });
  assert.notEqual(a.id, b.id);
  assert.match(b.id, /^[\w-]+$/);
  rmSync(root, { recursive: true });
});

test("updateRecording changes the recording state and keeps the rest", () => {
  const root = fresh();
  const { id, dir } = createMeeting(root, SYNC, { now: new Date(), timeZone: "UTC" });
  updateRecording(root, id, { state: "failed", error: "No microphone" });
  const meeting = json(join(dir, "meeting.json"));
  assert.equal(meeting.recording.state, "failed");
  assert.equal(meeting.recording.error, "No microphone");
  assert.equal(meeting.title, "Синк");
  rmSync(root, { recursive: true });
});

test("writes are atomic: no temporary files are left behind", () => {
  const root = fresh();
  writeStatus(root, { calendar: { state: "ok" }, recording: null }, { now: new Date("2026-12-16T08:00:00Z") });
  writeUpcoming(root, []);
  assert.deepEqual(readdirSync(root).sort(), ["status.json", "upcoming.json"]);
  assert.equal(json(join(root, "status.json")).updatedAt, "2026-12-16T08:00:00.000Z");
  rmSync(root, { recursive: true });
});

test("readSettings defaults to ask without a file and ignores an unknown mode", () => {
  const root = fresh();
  assert.deepEqual(readSettings(root), { mode: "ask", calendarUrl: "" });
  writeFileSync(join(root, "settings.json"), JSON.stringify({ mode: "loud", calendarUrl: "https://x/basic.ics" }));
  assert.deepEqual(readSettings(root), { mode: "ask", calendarUrl: "https://x/basic.ics" });
  writeFileSync(join(root, "settings.json"), "{broken");
  assert.deepEqual(readSettings(root), { mode: "ask", calendarUrl: "" });
  rmSync(root, { recursive: true });
});

test("readSettings makes the file with the secret calendar address private", () => {
  const root = fresh();
  const path = join(root, "settings.json");
  writeFileSync(path, JSON.stringify({ mode: "auto", calendarUrl: "https://x/basic.ics" }));
  chmodSync(path, 0o644);
  assert.equal(readSettings(root).mode, "auto");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  rmSync(root, { recursive: true });
});

test("recorder state remembers handled meetings and forgets ones older than two days", () => {
  const root = fresh();
  const now = new Date("2026-12-16T12:00:00Z");
  writeRecorderState(root, {
    handled: { "old/2026-12-13T08:00:00.000Z": "2026-12-13T08:00:00.000Z", "new/x": "2026-12-16T08:00:00.000Z" },
  });
  const state = readRecorderState(root, { now });
  assert.deepEqual([...state.handled.keys()], ["new/x"]);
  assert.equal(readRecorderState(fresh(), { now }).handled.size, 0);
  rmSync(root, { recursive: true });
});

test("a stop request is a file the UI creates and the recorder clears", () => {
  const root = fresh();
  const { id, dir } = createMeeting(root, SYNC, { now: new Date(), timeZone: "UTC" });
  assert.equal(stopRequested(root, id), false);
  writeFileSync(join(dir, "stop"), "");
  assert.equal(stopRequested(root, id), true);
  clearStop(root, id);
  assert.equal(existsSync(join(dir, "stop")), false);
  rmSync(root, { recursive: true });
});

test("refuses ids that could leave the meetings folder", () => {
  assert.throws(() => updateRecording(fresh(), "../x", { state: "done" }), /Invalid meeting id/);
  assert.throws(() => stopRequested(fresh(), "a/b"), /Invalid meeting id/);
});

test("the meetings folder is private, so the calendar address in it is never readable by others", () => {
  const parent = fresh();
  const root = join(parent, "meetings");
  ensureRoot(root);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  chmodSync(root, 0o755);
  writeUpcoming(root, []);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  rmSync(parent, { recursive: true });
});

test("a failed atomic write leaves no temporary file behind", () => {
  const root = fresh();
  mkdirSync(join(root, "blocked.json"));
  assert.throws(() => writeJsonAtomic(join(root, "blocked.json"), { a: 1 }));
  assert.deepEqual(readdirSync(root), ["blocked.json"]);
  rmSync(root, { recursive: true });
});

test("writeStatus always stamps the time of the write", () => {
  const root = fresh();
  writeStatus(root, { updatedAt: "2000-01-01T00:00:00.000Z", recording: null }, { now: new Date("2026-12-16T08:00:00Z") });
  assert.equal(json(join(root, "status.json")).updatedAt, "2026-12-16T08:00:00.000Z");
  rmSync(root, { recursive: true });
});

test("reading the settings makes a folder the UI created loosely private", () => {
  const parent = fresh();
  const root = join(parent, "meetings");
  mkdirSync(root, { mode: 0o755 });
  chmodSync(root, 0o755);
  writeFileSync(join(root, "settings.json"), JSON.stringify({ calendarUrl: "https://x/basic.ics" }), { mode: 0o644 });
  readSettings(root);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  rmSync(parent, { recursive: true });
});

test("updating a recording keeps the folder private too", () => {
  const root = fresh();
  const { id } = createMeeting(root, SYNC, { now: new Date(), timeZone: "UTC" });
  chmodSync(root, 0o755);
  updateRecording(root, id, { state: "done" });
  assert.equal(statSync(root).mode & 0o777, 0o700);
  rmSync(root, { recursive: true });
});

test("an invalid id is refused before anything is created on disk", () => {
  const parent = fresh();
  const root = join(parent, "meetings");
  assert.throws(() => updateRecording(root, "../escape", { state: "done" }), /Invalid meeting id/);
  assert.throws(() => stopRequested(root, "../escape"), /Invalid meeting id/);
  assert.throws(() => clearStop(root, "../escape"), /Invalid meeting id/);
  assert.equal(existsSync(root), false);
  rmSync(parent, { recursive: true });
});

test("every function that reads or writes the folder keeps it private", () => {
  const root = fresh();
  const { id } = createMeeting(root, SYNC, { now: new Date(), timeZone: "UTC" });
  for (const touch of [
    () => readRecorderState(root),
    () => stopRequested(root, id),
    () => clearStop(root, id),
  ]) {
    chmodSync(root, 0o755);
    touch();
    assert.equal(statSync(root).mode & 0o777, 0o700);
  }
  rmSync(root, { recursive: true });
});
