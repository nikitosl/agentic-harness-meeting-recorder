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

function setup({
  mode = "ask",
  ics = ICS("20261216T110000Z", "20261216T114500Z"),
  answer = "record",
  started = () => Promise.resolve({ channels: ["mic", "system"] }),
  zoomActive,
  stopGate = () => undefined,
} = {}) {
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
      const body = typeof ics === "function" ? ics(url) : ics;
      if (body instanceof Error) throw body;
      return body;
    },
    ask: async (meeting) => {
      log.push(["ask", meeting.title]);
      return typeof answer === "function" ? answer() : answer;
    },
    notifyRecording: (meeting) => log.push(["recording", meeting.title]),
    openUrl: (url) => log.push(["open", url]),
    zoomActive: zoomActive ?? (async () => zoom),
    startRecording: ({ dir }) => {
      log.push(["start", dir]);
      let chunkListener = null;
      const recording = {
        started: started(),
        onChunk: (listener) => { chunkListener = listener; },
        setLive: (on) => log.push(["helper-live", on]),
        chunk: (chunk) => chunkListener?.(chunk),
        onExit: (listener) => { helperExit = listener; },
        stop: async () => {
          await stopGate();
          log.push(["stop"]);
          writeFileSync(join(dir, "mic.m4a"), "m");
          return { ok: true, error: "", frames: { mic: 10 } };
        },
      };
      recordings.push(recording);
      return recording;
    },
    transcribe: async (rootDir, id) => log.push(["transcribe", id]),
    createLive: ({ id }) => ({
      add: (chunk) => log.push(["live-chunk", id, chunk.file]),
      setEnabled: (on) => log.push(["live-enabled", on]),
      stop: async () => log.push(["live-stop", id]),
    }),
    onChange: (state) => log.push(["state", state.recording?.title ?? null]),
    timeZone: "UTC",
  };
  const recorder = createRecorder(deps);
  return {
    root, log, recorder,
    setZoom: (value) => { zoom = value; },
    setSettings: (settings) => writeFileSync(join(root, "settings.json"), JSON.stringify(settings)),
    killHelper: () => helperExit?.({ ok: false, error: "The recording helper stopped unexpectedly (code 1).", expected: false }),
    recordings,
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("a late answer does not record once recording was turned off", async () => {
  const reply = deferred();
  const { root, log, recorder, setSettings, meetingDirs } = setup({ answer: () => reply.promise });
  await recorder.tick(at("11:00"));
  setSettings({ mode: "off", calendarUrl: "https://cal/secret.ics" });
  reply.resolve("record");
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "open").length, 0);
  assert.deepEqual(meetingDirs(), []);
  rmSync(root, { recursive: true });
});

test("a late answer does not record a meeting that is already over", async () => {
  const reply = deferred();
  const { root, log, recorder, meetingDirs } = setup({ answer: () => reply.promise });
  await recorder.tick(at("11:00"));
  await recorder.tick(at("11:50"));
  reply.resolve("record");
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "open").length, 0);
  assert.deepEqual(meetingDirs(), []);
  rmSync(root, { recursive: true });
});

test("a stop while the helper is starting waits for it and keeps one outcome", async () => {
  const start = deferred();
  const { root, log, recorder, meetingDirs } = setup({ mode: "auto", started: () => start.promise });
  await recorder.tick(at("11:00"));
  const stopping = recorder.stop(at("11:01"));
  start.reject(new Error("Microphone access was denied."));
  await stopping;
  await recorder.idle();
  const [id] = meetingDirs();
  const { recording } = json(join(root, id, "meeting.json"));
  assert.equal(recording.state, "failed");
  assert.match(recording.error, /Microphone/);
  assert.equal(log.filter(([e]) => e === "transcribe").length, 0);
  assert.equal(log.filter(([e]) => e === "recording").length, 0);
  rmSync(root, { recursive: true });
});

test("a stop while the helper is starting stops it once it has started", async () => {
  const start = deferred();
  const { root, log, recorder, meetingDirs } = setup({ mode: "auto", started: () => start.promise });
  await recorder.tick(at("11:00"));
  const stopping = recorder.stop(at("11:01"));
  start.resolve({ channels: ["mic", "system"] });
  await stopping;
  await recorder.idle();
  const [id] = meetingDirs();
  assert.equal(json(join(root, id, "meeting.json")).recording.state, "transcribing");
  assert.equal(log.filter(([e]) => e === "stop").length, 1);
  assert.equal(log.filter(([e]) => e === "transcribe").length, 1);
  rmSync(root, { recursive: true });
});

test("says it is recording only when the helper really started", async () => {
  const { root, log, recorder } = setup({
    mode: "auto",
    started: () => Promise.reject(new Error("Microphone access was denied.")),
  });
  await recorder.tick(at("11:00"));
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "recording").length, 0);
  assert.equal(json(join(root, "status.json")).recording, null);
  rmSync(root, { recursive: true });
});

test("meetings of the old calendar are dropped when a new address fails", async () => {
  const good = ICS("20261216T110000Z", "20261216T114500Z");
  const { root, log, recorder, setSettings, meetingDirs } = setup({
    ics: (url) => (url.includes("new") ? new Error("HTTP 404") : good),
  });
  await recorder.tick(at("10:30"));
  setSettings({ mode: "ask", calendarUrl: "https://cal/new.ics" });
  await recorder.tick(at("11:00"));
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "ask").length, 0);
  assert.deepEqual(json(join(root, "upcoming.json")), []);
  assert.deepEqual(meetingDirs(), []);
  rmSync(root, { recursive: true });
});

test("keeps the meetings it has when the same address fails for a moment", async () => {
  let fail = false;
  const good = ICS("20261216T110000Z", "20261216T114500Z");
  const { root, log, recorder } = setup({ ics: () => (fail ? new Error("offline") : good) });
  await recorder.tick(at("10:50"));
  fail = true;
  await recorder.tick(at("11:00"));
  await recorder.idle();
  assert.equal(json(join(root, "status.json")).calendar.state, "error");
  assert.equal(log.filter(([e]) => e === "ask").length, 1);
  rmSync(root, { recursive: true });
});

test("reads the calendar at once when its address is removed and put back", async () => {
  const { root, log, recorder, setSettings } = setup();
  await recorder.tick(at("09:00"));
  setSettings({ mode: "ask" });
  await recorder.tick(at("09:01"));
  setSettings({ mode: "ask", calendarUrl: "https://cal/secret.ics" });
  await recorder.tick(at("09:02"));
  assert.equal(json(join(root, "status.json")).calendar.state, "ok");
  assert.equal(log.filter(([e]) => e === "fetch").length, 2);
  rmSync(root, { recursive: true });
});

const event = (uid, start, end, url) => [
  "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261201T000000Z", `SUMMARY:${uid}`,
  `DTSTART:${start}`, `DTEND:${end}`, `LOCATION:${url}`, "END:VEVENT",
];
const calendar = (...events) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", ...events.flat(), "END:VCALENDAR"].join("\r\n");

test("a stop during the Zoom check does not break the round", async () => {
  let zoomCheck = null;
  const { root, recorder } = setup({
    mode: "auto",
    zoomActive: () => new Promise((resolve) => { zoomCheck = resolve; }),
  });
  await recorder.tick(at("11:00"));
  await recorder.idle();
  const round = recorder.tick(at("11:01"));
  await new Promise((resolve) => setImmediate(resolve));
  await recorder.stop(at("11:01"));
  zoomCheck(true);
  await round;
  await recorder.idle();
  assert.equal(recorder.recording, null);
  rmSync(root, { recursive: true });
});

test("no second recording starts while the first is still stopping", async () => {
  const start = deferred();
  let starts = 0;
  const { root, log, recorder } = setup({
    mode: "auto",
    ics: calendar(
      event("a", "20261216T110000Z", "20261216T114500Z", "https://zoom.us/j/1"),
      event("b", "20261216T110200Z", "20261216T113000Z", "https://zoom.us/j/2"),
    ),
    started: () => (starts++ === 0 ? start.promise : Promise.resolve({ channels: ["mic"] })),
  });
  await recorder.tick(at("11:00"));
  const stopping = recorder.stop(at("11:01"));
  await recorder.tick(at("11:02"));
  assert.equal(log.filter(([e]) => e === "start").length, 1, "b waits until a has stopped");
  start.resolve({ channels: ["mic", "system"] });
  await stopping;
  await recorder.idle();
  await recorder.tick(at("11:03"));
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "start").length, 2);
  rmSync(root, { recursive: true });
});

test("a late answer records the meeting as the calendar has it now", async () => {
  const reply = deferred();
  let ics = calendar(event("sync", "20261216T110000Z", "20261216T114500Z", "https://zoom.us/j/old"));
  const { root, log, recorder, meetingDirs } = setup({ ics: () => ics, answer: () => reply.promise });
  await recorder.tick(at("11:00"));
  ics = calendar(event("sync", "20261216T110500Z", "20261216T115000Z", "https://zoom.us/j/new"));
  await recorder.tick(at("11:06"));
  reply.resolve("record");
  await recorder.idle();
  assert.deepEqual(log.find(([e]) => e === "open"), ["open", "https://zoom.us/j/new"]);
  const [id] = meetingDirs();
  assert.equal(json(join(root, id, "meeting.json")).start, "2026-12-16T11:05:00.000Z");
  rmSync(root, { recursive: true });
});

test("a late answer does not record a meeting moved to later", async () => {
  const reply = deferred();
  let ics = calendar(event("sync", "20261216T110000Z", "20261216T114500Z", "https://zoom.us/j/1"));
  const { root, log, recorder, meetingDirs } = setup({ ics: () => ics, answer: () => reply.promise });
  await recorder.tick(at("11:00"));
  ics = calendar(event("sync", "20261216T150000Z", "20261216T154500Z", "https://zoom.us/j/1"));
  await recorder.tick(at("11:06"));
  reply.resolve("record");
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "open").length, 0);
  assert.deepEqual(meetingDirs(), []);
  rmSync(root, { recursive: true });
});

test("a slow answer from the old calendar does not replace the new one", async () => {
  const slow = deferred();
  const { root, recorder, setSettings } = setup({
    ics: (url) =>
      url.includes("new")
        ? calendar(event("new", "20261216T120000Z", "20261216T123000Z", "https://zoom.us/j/new"))
        : slow.promise,
  });
  const first = recorder.tick(at("10:00"));
  setSettings({ mode: "ask", calendarUrl: "https://cal/new.ics" });
  await recorder.tick(at("10:01"));
  slow.resolve(calendar(event("old", "20261216T120000Z", "20261216T123000Z", "https://zoom.us/j/old")));
  await first;
  await recorder.tick(at("10:02"));
  assert.deepEqual(json(join(root, "upcoming.json")).map((m) => m.title), ["new"]);
  rmSync(root, { recursive: true });
});

test("a round overtaken by a newer one does nothing with old settings", async () => {
  const slow = deferred();
  const { root, log, recorder, setSettings, meetingDirs } = setup({
    mode: "auto",
    ics: (url) =>
      url.includes("new")
        ? calendar(event("new", "20261216T110000Z", "20261216T113000Z", "https://zoom.us/j/new"))
        : slow.promise,
  });
  const first = recorder.tick(at("11:00"));
  setSettings({ mode: "off", calendarUrl: "https://cal/new.ics" });
  await recorder.tick(at("11:00"));
  slow.resolve(calendar(event("old", "20261216T110000Z", "20261216T113000Z", "https://zoom.us/j/old")));
  await first;
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "start").length, 0);
  assert.deepEqual(meetingDirs(), []);
  rmSync(root, { recursive: true });
});

test("a mode changed during a slow calendar read applies to that round", async () => {
  const slow = deferred();
  const { root, log, recorder, setSettings } = setup({ mode: "auto", ics: () => slow.promise });
  const round = recorder.tick(at("11:00"));
  setSettings({ mode: "off", calendarUrl: "https://cal/secret.ics" });
  slow.resolve(ICS("20261216T110000Z", "20261216T114500Z"));
  await round;
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "start").length, 0);
  rmSync(root, { recursive: true });
});

test("a calendar address changed during a slow read is not acted on with the old meetings", async () => {
  const slow = deferred();
  const { root, log, recorder, setSettings } = setup({
    mode: "auto",
    ics: (url) => (url.includes("new") ? calendar() : slow.promise),
  });
  const round = recorder.tick(at("11:00"));
  setSettings({ mode: "auto", calendarUrl: "https://cal/new.ics" });
  slow.resolve(ICS("20261216T110000Z", "20261216T114500Z"));
  await round;
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "start").length, 0);
  rmSync(root, { recursive: true });
});

test("settings changed while a recording stops apply before the next one starts", async () => {
  const gate = deferred();
  let gated = false;
  const { root, log, recorder, setSettings } = setup({
    mode: "auto",
    ics: calendar(
      event("a", "20261216T103000Z", "20261216T110000Z", "https://zoom.us/j/1"),
      event("b", "20261216T110100Z", "20261216T113000Z", "https://zoom.us/j/2"),
    ),
    stopGate: () => (gated ? gate.promise : undefined),
  });
  await recorder.tick(at("10:30"));
  await recorder.idle();
  gated = true;
  const round = recorder.tick(at("11:01"));
  await new Promise((resolve) => setImmediate(resolve));
  setSettings({ mode: "off", calendarUrl: "https://cal/secret.ics" });
  gate.resolve();
  await round;
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "stop").length, 1);
  assert.equal(log.filter(([e]) => e === "start").length, 1, "b is not recorded");
  rmSync(root, { recursive: true });
});

const rules = (root, value) => writeFileSync(join(root, "meeting-rules.json"), JSON.stringify(value));

test("a meeting set to record automatically is recorded without asking", async () => {
  const { root, log, recorder, meetingDirs } = setup();
  rules(root, { sync: { mode: "auto", title: "Sync" } });
  await recorder.tick(at("11:00"));
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "ask").length, 0);
  assert.equal(meetingDirs().length, 1);
  rmSync(root, { recursive: true });
});

test("a meeting set not to record, or hidden, is neither asked about nor recorded", async () => {
  for (const mode of ["skip", "hidden"]) {
    const { root, log, recorder, meetingDirs } = setup({ mode: "auto" });
    rules(root, { sync: { mode, title: "Sync" } });
    await recorder.tick(at("11:00"));
    await recorder.idle();
    assert.equal(log.filter(([e]) => e === "ask").length, 0, mode);
    assert.deepEqual(meetingDirs(), [], mode);
    rmSync(root, { recursive: true });
  }
});

test("a meeting set to ask is asked about even when new meetings are not offered", async () => {
  const { root, log, recorder } = setup({ mode: "off", answer: "skip" });
  rules(root, { sync: { mode: "ask", title: "Sync" } });
  await recorder.tick(at("11:00"));
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "ask").length, 1);
  rmSync(root, { recursive: true });
});

test("a rule for a series applies to all its future meetings", async () => {
  const series = calendar(event("daily", "20261215T110000Z", "20261215T111500Z", "https://zoom.us/j/9"))
    .replace("LOCATION:https://zoom.us/j/9", "LOCATION:https://zoom.us/j/9\r\nRRULE:FREQ=DAILY");
  const { root, log, recorder, meetingDirs } = setup({ ics: series });
  rules(root, { daily: { mode: "auto", title: "daily" } });
  await recorder.tick(at("10:30"));
  const [next] = json(join(root, "upcoming.json"));
  assert.deepEqual([next.uid, next.recurring, next.rule, next.plan], ["daily", true, "auto", "record"]);
  assert.notEqual(next.occurrenceId, "daily");
  await recorder.tick(at("11:00"));
  await recorder.idle();
  assert.equal(meetingDirs().length, 1);
  assert.equal(log.filter(([e]) => e === "ask").length, 0);
  rmSync(root, { recursive: true });
});

test("the plan carries what the Meetings page shows about each upcoming meeting", async () => {
  const ics = ICS("20261216T110000Z", "20261216T114500Z", ["DESCRIPTION:Agenda", "ORGANIZER;CN=Ivan:mailto:i@example.com"]);
  const { root, recorder } = setup({ ics });
  rules(root, { other: { mode: "hidden", title: "Old" } });
  await recorder.tick(at("09:00"));
  const [meeting] = json(join(root, "upcoming.json"));
  assert.equal(meeting.uid, "sync");
  assert.equal(meeting.recurring, false);
  assert.equal(meeting.description, "Agenda");
  assert.deepEqual(meeting.organizer, { name: "Ivan", email: "i@example.com" });
  assert.equal(meeting.attendees[0].name, "Olga");
  assert.equal(meeting.attendees[0].status, "accepted");
  assert.equal(meeting.rule, null);
  assert.equal(meeting.plan, "ask");
  rmSync(root, { recursive: true });
});

test("a hidden meeting stays in the plan marked hidden, so it can be brought back", async () => {
  const { root, recorder } = setup();
  rules(root, { sync: { mode: "hidden", title: "Sync" } });
  await recorder.tick(at("09:00"));
  const [meeting] = json(join(root, "upcoming.json"));
  assert.equal(meeting.rule, "hidden");
  assert.equal(meeting.plan, "hidden");
  rmSync(root, { recursive: true });
});

test("a refresh request reads the calendar at once and is cleared", async () => {
  const { root, log, recorder } = setup();
  await recorder.tick(at("09:00"));
  writeFileSync(join(root, "refresh"), "");
  await recorder.tick(at("09:01"));
  assert.equal(log.filter(([e]) => e === "fetch").length, 2);
  assert.equal(existsSync(join(root, "refresh")), false);
  rmSync(root, { recursive: true });
});

test("a late answer does not record a meeting set not to record meanwhile", async () => {
  const reply = deferred();
  const { root, log, recorder, meetingDirs } = setup({ answer: () => reply.promise });
  await recorder.tick(at("11:00"));
  rules(root, { sync: { mode: "skip", title: "Sync" } });
  reply.resolve("record");
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "open").length, 0);
  assert.deepEqual(meetingDirs(), []);
  rmSync(root, { recursive: true });
});

test("a rule saved for any copy of a duplicated meeting applies to the meeting", async () => {
  const copy = (uid) =>
    event(uid, "20261216T110000Z", "20261216T114500Z", "https://zoom.us/j/1").map((line) =>
      line.replace(`SUMMARY:${uid}`, "SUMMARY:Standup"));
  const { root, log, recorder, meetingDirs } = setup({ mode: "auto", ics: calendar(copy("a"), copy("b")) });
  // The copy the recorder keeps is "a"; the rule was saved for "b".
  rules(root, { b: { mode: "hidden", title: "Standup" } });
  await recorder.tick(at("10:00"));
  const [planned] = json(join(root, "upcoming.json"));
  assert.equal(planned.uid, "a");
  assert.deepEqual(planned.uids, ["a", "b"], "the page saves a choice for every copy");
  assert.equal(planned.rule, "hidden");
  assert.equal(planned.plan, "hidden");
  await recorder.tick(at("11:00"));
  await recorder.idle();
  assert.deepEqual(meetingDirs(), []);
  assert.equal(log.filter(([e]) => e === "ask").length, 0);
  rmSync(root, { recursive: true });
});

test("a broken rules file keeps the last rules read instead of lifting them", async () => {
  const { root, recorder, meetingDirs } = setup({ mode: "auto" });
  rules(root, { sync: { mode: "skip", title: "Sync" } });
  await recorder.tick(at("10:58"));
  writeFileSync(join(root, "meeting-rules.json"), "{ broken");
  await recorder.tick(at("11:00"));
  await recorder.idle();
  assert.deepEqual(meetingDirs(), []);
  rmSync(root, { recursive: true });
});

test("a broken rules file at the start asks instead of recording automatically", async () => {
  const { root, log, recorder, meetingDirs } = setup({ mode: "auto", answer: "skip" });
  writeFileSync(join(root, "meeting-rules.json"), "{ broken");
  await recorder.tick(at("11:00"));
  await recorder.idle();
  assert.deepEqual(meetingDirs(), []);
  assert.equal(log.filter(([e]) => e === "ask").length, 1);
  rmSync(root, { recursive: true });
});

test("every calendar event is planned and offered, and Record opens its link if it has one", async () => {
  const ics = calendar(
    event("meet", "20261216T110000Z", "20261216T114500Z", "https://meet.google.com/abc-defg-hij"),
  ).concat("");
  const noLink = calendar(event("lunch", "20261216T110000Z", "20261216T120000Z", "Room 4"));
  for (const [feed, link] of [[ics, "https://meet.google.com/abc-defg-hij"], [noLink, null]]) {
    const { root, log, recorder, meetingDirs } = setup({ ics: feed });
    await recorder.tick(at("10:30"));
    const [planned] = json(join(root, "upcoming.json"));
    assert.equal(planned.meetingUrl, link);
    assert.equal(planned.plan, "ask");
    await recorder.tick(at("11:00"));
    await recorder.idle();
    assert.equal(log.filter(([e]) => e === "ask").length, 1);
    assert.deepEqual(log.filter(([e]) => e === "open").map(([, url]) => url), link ? [link] : []);
    assert.equal(meetingDirs().length, 1);
    rmSync(root, { recursive: true });
  }
});

test("Record now records at once without a calendar event and stops only on Stop", async () => {
  const { root, log, recorder, meetingDirs } = setup({ ics: calendar() });
  assert.equal(await recorder.recordNow(at("09:00"), "Meeting 09:00"), true);
  const [id] = meetingDirs();
  const meeting = json(join(root, id, "meeting.json"));
  assert.equal(meeting.title, "Meeting 09:00");
  assert.equal(meeting.end, null);
  assert.equal(meeting.recording.state, "recording");
  await recorder.tick(at("13:00"));
  assert.equal(log.filter(([e]) => e === "stop").length, 0, "no scheduled end to stop at");
  await recorder.stop(at("13:05"));
  await recorder.idle();
  assert.equal(log.filter(([e]) => e === "stop").length, 1);
  rmSync(root, { recursive: true });
});

test("Record now does nothing while a recording runs", async () => {
  const { root, recorder, meetingDirs } = setup({ mode: "auto" });
  await recorder.tick(at("11:00"));
  await recorder.idle();
  assert.equal(await recorder.recordNow(at("11:05"), "Meeting 11:05"), false);
  assert.equal(meetingDirs().length, 1);
  rmSync(root, { recursive: true });
});

test("live transcript turns on when the UI leaves a live file, and off when it is removed", async () => {
  const { root, log, recorder, meetingDirs } = setup({ mode: "auto" });
  await recorder.checkLive();
  assert.equal(log.filter(([e]) => e.includes("live")).length, 0, "nothing to do without a recording");
  await recorder.tick(at("11:00"));
  await recorder.idle();
  const [id] = meetingDirs();
  await recorder.checkLive();
  assert.equal(log.filter(([e]) => e.includes("live")).length, 0, "off by default");

  writeFileSync(join(root, id, "live"), "");
  await recorder.checkLive();
  await recorder.checkLive();
  assert.deepEqual(log.filter(([e]) => e.includes("live")), [["helper-live", true], ["live-enabled", true]]);

  rmSync(join(root, id, "live"));
  await recorder.checkLive();
  assert.deepEqual(log.filter(([e]) => e.includes("live")).slice(2), [["helper-live", false], ["live-enabled", false]]);
  rmSync(root, { recursive: true });
});

test("live chunks from the helper reach the live transcript, which stops before the full transcription", async () => {
  const { root, log, recorder, recordings, meetingDirs } = setup({ mode: "auto" });
  await recorder.tick(at("11:00"));
  await recorder.idle();
  const [id] = meetingDirs();
  recordings[0].chunk({ channel: "mic", file: "/x/mic-1.wav", start: 0, end: 3 });
  assert.deepEqual(log.find(([e]) => e === "live-chunk"), ["live-chunk", id, "/x/mic-1.wav"]);

  writeFileSync(join(root, id, "stop"), "");
  await recorder.tick(at("11:10"));
  await recorder.idle();
  const order = log.filter(([e]) => e === "live-stop" || e === "transcribe").map(([e]) => e);
  assert.deepEqual(order, ["live-stop", "transcribe"]);
  rmSync(root, { recursive: true });
});

test("a helper that dies or a crash leaves no live request behind", async () => {
  const { root, recorder, killHelper, meetingDirs } = setup({ mode: "auto" });
  await recorder.tick(at("11:00"));
  await recorder.idle();
  const [id] = meetingDirs();
  writeFileSync(join(root, id, "live"), "");
  await recorder.checkLive();
  killHelper();
  await recorder.idle();
  assert.equal(existsSync(join(root, id, "live")), false);
  rmSync(root, { recursive: true });
});

test("after a crash, recovery clears the live transcript of an interrupted meeting", async () => {
  const { root, recorder, meetingDirs } = setup({ mode: "auto" });
  await recorder.tick(at("11:00"));
  await recorder.idle();
  const [id] = meetingDirs();
  const path = join(root, id, "meeting.json");
  const meeting = json(path);
  writeFileSync(path, JSON.stringify({ ...meeting, recording: { ...meeting.recording, live: { state: "listening", error: null } } }));
  writeFileSync(join(root, id, "live"), "");
  const restarted = createRecorder({ root, fetchCalendar: async () => "", ask: async () => "skip", startRecording: () => { throw new Error("unused"); }, transcribe: async () => {}, timeZone: "UTC" });
  await restarted.recover();
  await restarted.idle();
  assert.equal(json(path).recording.live, null);
  assert.equal(existsSync(join(root, id, "live")), false);
  rmSync(root, { recursive: true });
});
