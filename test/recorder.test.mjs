import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRecorder } from "../src/recorder.mjs";

const ICS = (start, end, extra = []) =>
  [
    "BEGIN:VCALENDAR", "VERSION:2.0",
    "BEGIN:VEVENT", "UID:sync", "DTSTAMP:20261201T000000Z", "SUMMARY:Sync",
    `DTSTART:${start}`, `DTEND:${end}`, "LOCATION:https://zoom.us/j/1",
    "ATTENDEE;CN=Olga;PARTSTAT=ACCEPTED:mailto:o@example.com", ...extra, "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

const at = (time) => new Date(`2026-12-16T${time}:00Z`);
const json = (path) => JSON.parse(readFileSync(path, "utf8"));

function setup({ mode = "ask", ics = ICS("20261216T110000Z", "20261216T114500Z"), answer = "record" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "meetings-"));
  writeFileSync(join(root, "settings.json"), JSON.stringify({ mode, calendarUrl: "https://cal/secret.ics" }));
  const log = [];
  let zoom = false;
  let helperExit = null;
  const recordings = [];
  const deps = {
    root,
    fetchCalendar: async (url) => {
      log.push(["fetch", url]);
      if (ics instanceof Error) throw ics;
      return ics;
    },
    ask: async (meeting) => {
      log.push(["ask", meeting.title]);
      return answer;
    },
    notifyRecording: (meeting) => log.push(["recording", meeting.title]),
    openUrl: (url) => log.push(["open", url]),
    zoomActive: async () => zoom,
    startRecording: ({ dir }) => {
      log.push(["start", dir]);
      const recording = {
        started: Promise.resolve({ channels: ["mic", "system"] }),
        onExit: (listener) => { helperExit = listener; },
        stop: async () => {
          log.push(["stop"]);
          writeFileSync(join(dir, "mic.m4a"), "m");
          return { ok: true, error: "", frames: { mic: 10 } };
        },
      };
      recordings.push(recording);
      return recording;
    },
    transcribe: async (rootDir, id) => log.push(["transcribe", id]),
    onChange: (state) => log.push(["state", state.recording?.title ?? null]),
    timeZone: "UTC",
  };
  const recorder = createRecorder(deps);
  return {
    root, log, recorder,
    setZoom: (value) => { zoom = value; },
    killHelper: () => helperExit?.({ ok: false, error: "The recording helper stopped unexpectedly (code 1).", expected: false }),
    meetingDirs: () => readdirSync(root).filter((name) => /^\d{8}-/.test(name)),
  };
}

test("asks at the start of a Zoom meeting and records it when the user agrees", async () => {
  const { root, log, recorder, meetingDirs } = setup();
  await recorder.tick(at("10:58"));
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "ask").length, 0);
  await recorder.tick(at("11:00"));
  await recorder.idle();
  assert.deepEqual(log.filter(([e]) => ["ask", "open"].includes(e)), [["ask", "Sync"], ["open", "https://zoom.us/j/1"]]);
  const [id] = meetingDirs();
  const meeting = json(join(root, id, "meeting.json"));
  assert.equal(meeting.title, "Sync");
  assert.equal(meeting.recording.state, "recording");
  assert.equal(meeting.attendees[0].name, "Olga");
  assert.equal(json(join(root, "status.json")).recording.meetingId, id);
  rmSync(root, { recursive: true });
});

test("does not ask again about a meeting the user skipped", async () => {
  const { root, log, recorder, meetingDirs } = setup({ answer: "skip" });
  await recorder.tick(at("11:00"));
  await recorder.idle();
  await recorder.tick(at("11:01"));
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "ask").length, 1);
  assert.deepEqual(meetingDirs(), []);
  rmSync(root, { recursive: true });
});

test("records without asking in auto mode and says so", async () => {
  const { root, log, recorder, meetingDirs } = setup({ mode: "auto" });
  await recorder.tick(at("11:00"));
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "ask").length, 0);
  assert.deepEqual(log.find(([e]) => e === "recording"), ["recording", "Sync"]);
  assert.equal(log.filter(([e]) => e === "open").length, 0, "auto mode does not open Zoom by itself");
  assert.equal(meetingDirs().length, 1);
  rmSync(root, { recursive: true });
});

test("stops when the UI asks, then transcribes", async () => {
  const { root, log, recorder, meetingDirs } = setup({ mode: "auto" });
  await recorder.tick(at("11:00"));
  await recorder.idle();
  const [id] = meetingDirs();
  writeFileSync(join(root, id, "stop"), "");
  await recorder.tick(at("11:10"));
  await recorder.idle();
  assert.ok(log.some(([e]) => e === "stop"));
  assert.ok(log.some(([e, value]) => e === "transcribe" && value === id));
  assert.equal(existsSync(join(root, id, "stop")), false);
  assert.equal(json(join(root, id, "meeting.json")).recording.state, "transcribing");
  assert.equal(json(join(root, "status.json")).recording, null);
  rmSync(root, { recursive: true });
});

test("stops when the Zoom call ends", async () => {
  const { root, log, recorder, setZoom } = setup({ mode: "auto" });
  await recorder.tick(at("11:00"));
  await recorder.idle();
  setZoom(true);
  await recorder.tick(at("11:01"));
  setZoom(false);
  await recorder.tick(at("11:30"));
  assert.equal(log.filter(([e]) => e === "stop").length, 0, "one quiet check is not enough");
  await recorder.tick(at("11:31"));
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "stop").length, 1);
  rmSync(root, { recursive: true });
});

test("stops a recording whose Zoom call never started once the meeting is over", async () => {
  const { root, log, recorder } = setup({ mode: "auto" });
  await recorder.tick(at("11:00"));
  await recorder.idle();
  await recorder.tick(at("11:44"));
  assert.equal(log.filter(([e]) => e === "stop").length, 0);
  await recorder.tick(at("11:46"));
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "stop").length, 1);
  rmSync(root, { recursive: true });
});

test("marks the meeting failed when the helper dies", async () => {
  const { root, recorder, killHelper, meetingDirs } = setup({ mode: "auto" });
  await recorder.tick(at("11:00"));
  await recorder.idle();
  const [id] = meetingDirs();
  killHelper();
  await recorder.idle();
  const { recording } = json(join(root, id, "meeting.json"));
  assert.equal(recording.state, "failed");
  assert.match(recording.error, /unexpectedly/);
  rmSync(root, { recursive: true });
});

test("writes the calendar status and the plan for upcoming meetings", async () => {
  const { root, recorder } = setup();
  await recorder.tick(at("09:00"));
  const status = json(join(root, "status.json"));
  assert.equal(status.calendar.state, "ok");
  assert.equal(status.recording, null);
  const upcoming = json(join(root, "upcoming.json"));
  assert.deepEqual(upcoming.map((m) => [m.title, m.plan, m.attendeeCount]), [["Sync", "ask", 1]]);
  assert.equal(JSON.stringify(status).includes("secret"), false);
  rmSync(root, { recursive: true });
});

test("reports a calendar that cannot be read without printing its address", async () => {
  const { root, recorder } = setup({ ics: new Error("HTTP 404 for https://cal/secret.ics") });
  await recorder.tick(at("09:00"));
  const { calendar } = json(join(root, "status.json"));
  assert.equal(calendar.state, "error");
  assert.equal(calendar.error.includes("secret"), false);
  rmSync(root, { recursive: true });
});

test("reports a missing calendar address", async () => {
  const { root, recorder } = setup();
  writeFileSync(join(root, "settings.json"), JSON.stringify({ mode: "ask" }));
  await recorder.tick(at("09:00"));
  assert.equal(json(join(root, "status.json")).calendar.state, "missing");
  rmSync(root, { recursive: true });
});

test("fetches the calendar every few minutes, not on every tick", async () => {
  const { root, log, recorder } = setup();
  await recorder.tick(at("09:00"));
  await recorder.tick(at("09:01"));
  await recorder.tick(at("09:06"));
  assert.equal(log.filter(([e]) => e === "fetch").length, 2);
  rmSync(root, { recursive: true });
});

test("after a crash, a meeting left recording is transcribed with what was saved", async () => {
  const { root, log, recorder } = setup();
  const { createMeeting } = await import("../src/store.mjs");
  const { id } = createMeeting(root, {
    occurrenceId: "old", title: "Old", start: at("08:00"), end: at("08:30"), zoomUrl: "https://zoom.us/j/2",
  }, { timeZone: "UTC" });
  await recorder.recover();
  await recorder.idle();
  assert.ok(log.some(([e, value]) => e === "transcribe" && value === id));
  assert.equal(json(join(root, id, "meeting.json")).recording.state, "transcribing");
  rmSync(root, { recursive: true });
});
