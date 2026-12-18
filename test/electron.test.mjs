import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  askWithNotification,
  checkZoom,
  FETCH_TIMEOUT_MS,
  fetchCalendarText,
  startMeetingRecorder,
  strings,
  trayMenu,
  withdraw,
} from "../src/electron.mjs";

const MEETING = {
  title: "Синк",
  start: new Date("2026-12-16T08:00:00Z"),
  end: new Date("2026-12-16T08:45:00Z"),
  zoomUrl: "https://zoom.us/j/1",
  attendees: [{}, {}, {}],
};

class FakeNotification extends EventEmitter {
  static last = null;
  static all = [];
  constructor(options) {
    super();
    this.options = options;
    FakeNotification.last = this;
    FakeNotification.all.push(this);
  }
  show() {
    this.shown = true;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }
}

test("the question names Google Meet for a Meet call and no service for an event without a link", () => {
  const t = strings("ru");
  const ask = (meeting) => {
    askWithNotification(meeting, { Notification: FakeNotification, t, timeZone: "Europe/Moscow" });
    const shown = FakeNotification.last;
    shown.close();
    return shown.options.body;
  };
  assert.match(ask({ ...MEETING, zoomUrl: null, meetingUrl: "https://meet.google.com/abc-defg-hij" }), /^Google Meet · 11:00–11:45/);
  assert.match(ask({ ...MEETING, zoomUrl: null, meetingUrl: null }), /^11:00–11:45 · 3 участника$/);
});

test("speaks Russian on a Russian system and English otherwise", () => {
  assert.equal(strings("ru-RU").record, "Записать");
  assert.equal(strings("en-US").record, "Record");
  assert.equal(strings("de").record, "Record");
});

test("asks with a Record button and resolves the user's choice", async () => {
  const t = strings("ru");
  const answer = askWithNotification(MEETING, { Notification: FakeNotification, t, timeZone: "Europe/Moscow" });
  const shown = FakeNotification.last;
  assert.equal(shown.shown, true);
  assert.equal(shown.options.title, "Записать «Синк»?");
  assert.match(shown.options.body, /Zoom · 11:00–11:45 · 3 участника/);
  assert.deepEqual(shown.options.actions, [{ type: "button", text: "Записать" }]);
  assert.equal(shown.options.closeButtonText, "Пропустить");
  shown.emit("action", {}, 0);
  assert.equal(await answer, "record");
});

test("a dismissed or ignored question counts as skip", async () => {
  const t = strings("en");
  const dismissed = askWithNotification(MEETING, { Notification: FakeNotification, t, timeZone: "UTC" });
  FakeNotification.last.emit("close");
  assert.equal(await dismissed, "skip");
  const ignored = askWithNotification(MEETING, { Notification: FakeNotification, t, timeZone: "UTC", timeoutMs: 20 });
  assert.equal(await ignored, "skip");
  assert.equal(FakeNotification.last.closed, true);
});

test("fetches the calendar and reports a failure without its address", async () => {
  const ok = await fetchCalendarText("https://cal/secret.ics", {
    fetch: async () => new Response("BEGIN:VCALENDAR"),
  });
  assert.equal(ok, "BEGIN:VCALENDAR");
  await assert.rejects(
    fetchCalendarText("https://cal/secret.ics", { fetch: async () => new Response("no", { status: 404 }) }),
    (error) => /404/.test(error.message) && !error.message.includes("secret"),
  );
  await assert.rejects(
    fetchCalendarText("https://cal/secret.ics", {
      fetch: async () => {
        throw new TypeError("fetch failed for https://cal/secret.ics");
      },
    }),
    (error) => !error.message.includes("secret"),
  );
  await assert.rejects(
    fetchCalendarText("https://cal/secret.ics", {
      fetch: async () => ({
        ok: true,
        text: async () => {
          throw new TypeError("body of https://cal/secret.ics was cut off");
        },
      }),
    }),
    (error) => !error.message.includes("secret"),
  );
});

test("a Zoom call is active while Zoom's meeting process runs", async () => {
  const run = (code) => (file, args, callback) => {
    assert.equal(file, "/usr/bin/pgrep");
    assert.deepEqual(args, ["-x", "CptHost"]);
    callback(code ? Object.assign(new Error("x"), { code }) : null);
  };
  assert.equal(await checkZoom({ execFile: run(0) }), true);
  assert.equal(await checkZoom({ execFile: run(1) }), false);
});

test("the tray menu shows the recording, a Stop item and the next meeting", () => {
  const t = strings("en");
  const menu = trayMenu(
    { recording: { title: "Sync", startedAt: new Date("2026-12-16T08:00:00Z") }, next: { title: "Planning", start: new Date("2026-12-16T11:00:00Z") } },
    { now: new Date("2026-12-16T08:12:34Z"), t, timeZone: "UTC" },
  );
  assert.deepEqual(menu.map((item) => item.label ?? item.type), [
    "● Recording · 12:34",
    "Sync",
    "Stop recording",
    "separator",
    "Open meetings",
    "Next: Planning, 11:00",
  ]);
  assert.equal(menu[2].action, "stop");
  assert.equal(menu[4].action, "open");
  assert.equal(menu[0].enabled, false);
});

test("the tray menu without a recording says so and offers to record now", () => {
  const menu = trayMenu({ recording: null, next: null }, { now: new Date(), t: strings("ru"), timeZone: "UTC" });
  assert.deepEqual(menu.map((item) => item.label ?? item.type), [
    "Запись не идёт",
    "Записать сейчас",
    "separator",
    "Открыть встречи",
  ]);
  assert.equal(menu[1].action, "recordNow");
});

test("the tray menu lists the projects below a line, in their order, to start a new session in", () => {
  const projects = [
    { id: "ws:/w/governance-tasks", label: "governance-tasks" },
    { id: "ws:/w/agentic-harness", label: "agentic-harness" },
  ];
  const menu = trayMenu({ recording: null, next: null, projects }, { now: new Date(), t: strings("ru"), timeZone: "UTC" });
  assert.deepEqual(menu.map((item) => item.label ?? item.type).slice(4), [
    "separator",
    "Новая сессия в",
    "governance-tasks",
    "agentic-harness",
  ]);
  assert.equal(menu[5].enabled, false);
  assert.deepEqual(menu.slice(6).map((item) => [item.action, item.id]), [
    ["project", "ws:/w/governance-tasks"],
    ["project", "ws:/w/agentic-harness"],
  ]);
});

test("the tray menu has no projects section without projects", () => {
  const menu = trayMenu({ recording: null, next: null, projects: [] }, { now: new Date(), t: strings("en"), timeZone: "UTC" });
  assert.equal(menu.at(-1).label, "Open meetings");
});

/** A stand-in for the parts of Electron the recorder uses. */
function fakeElectron({ openExternal = async () => {} } = {}) {
  const calls = { opened: [], menus: 0, destroyed: false, afterDestroy: 0, menu: [] };
  class Tray {
    setToolTip() {}
    setContextMenu(menu) {
      if (calls.destroyed) calls.afterDestroy += 1;
      calls.menus += 1;
      calls.menu = menu;
    }
    setTitle() {
      if (calls.destroyed) calls.afterDestroy += 1;
    }
    destroy() {
      calls.destroyed = true;
    }
  }
  return {
    calls,
    electron: {
      app: { getLocale: () => "en-US" },
      Menu: { buildFromTemplate: (template) => template },
      Notification: FakeNotification,
      Tray,
      nativeImage: {
        createFromPath: (path) => {
          calls.icon = path;
          return { setTemplateImage: (value) => { calls.template = value; } };
        },
      },
      shell: {
        openExternal: (url) => {
          calls.opened.push(url);
          return openExternal(url);
        },
      },
    },
  };
}

const stamp = (date) => date.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");

/** A calendar with one Zoom meeting that starts now. */
function calendarNow() {
  const start = new Date(Math.floor(Date.now() / 60_000) * 60_000);
  const end = new Date(+start + 30 * 60_000);
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:now", "DTSTAMP:20261201T000000Z",
    "SUMMARY:Now", `DTSTART:${stamp(start)}`, `DTEND:${stamp(end)}`,
    "LOCATION:https://zoom.us/j/1", "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
}

function recorderRoot(mode) {
  const root = mkdtempSync(join(tmpdir(), "meetings-app-"));
  writeFileSync(join(root, "settings.json"), JSON.stringify({ mode, calendarUrl: "https://cal/secret.ics" }));
  return root;
}

async function until(check, what) {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}

function fakeRecording(log) {
  return ({ dir }) => {
    log.push("start");
    return {
      started: Promise.resolve({ channels: ["mic"] }),
      onExit: () => {},
      stop: async () => ({ ok: true }),
    };
  };
}

test("stopping the app withdraws an open question and records nothing", async () => {
  FakeNotification.all = [];
  const root = recorderRoot("ask");
  const { electron, calls } = fakeElectron();
  const log = [];
  const app = startMeetingRecorder({
    electron, root, timeZone: "UTC",
    fetchCalendar: async () => calendarNow(),
    startRecording: fakeRecording(log),
    transcribe: async () => {},
  });
  await until(() => FakeNotification.all.length === 1, "the question");
  const question = FakeNotification.all[0];
  await app.stop();
  question.emit("action", {}, 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(question.closed, true);
  assert.deepEqual(calls.opened, []);
  assert.deepEqual(log, []);
  assert.equal(calls.afterDestroy, 0);
  rmSync(root, { recursive: true });
});

test("stopping right after the start leaves the menu bar alone", async () => {
  const root = recorderRoot("off");
  const { electron, calls } = fakeElectron();
  const app = startMeetingRecorder({
    electron, root, timeZone: "UTC",
    fetchCalendar: async () => calendarNow(),
    startRecording: fakeRecording([]),
    transcribe: async () => {},
  });
  await app.stop();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls.afterDestroy, 0);
  rmSync(root, { recursive: true });
});

test("keeps the Recording notification until the recording ends", async () => {
  FakeNotification.all = [];
  const root = recorderRoot("auto");
  const { electron } = fakeElectron();
  const log = [];
  const app = startMeetingRecorder({
    electron, root, timeZone: "UTC",
    fetchCalendar: async () => calendarNow(),
    startRecording: fakeRecording(log),
    transcribe: async () => {},
  });
  await until(() => FakeNotification.all.length === 1, "the Recording notification");
  const notice = FakeNotification.all[0];
  assert.equal(app.notifications.has(notice), true, "held, so it is not garbage collected");
  await app.stop();
  assert.equal(notice.closed, true);
  assert.equal(app.notifications.size, 0);
  rmSync(root, { recursive: true });
});

test("a Zoom link that cannot be opened is only logged", async () => {
  FakeNotification.all = [];
  const root = recorderRoot("ask");
  const { electron, calls } = fakeElectron({ openExternal: () => Promise.reject(new Error("cannot open Zoom")) });
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error.message);
  process.on("unhandledRejection", onUnhandled);
  const app = startMeetingRecorder({
    electron, root, timeZone: "UTC",
    fetchCalendar: async () => calendarNow(),
    startRecording: fakeRecording([]),
    transcribe: async () => {},
  });
  await until(() => FakeNotification.all.length === 1, "the question");
  FakeNotification.all[0].emit("action", {}, 0);
  await until(() => calls.opened.length === 1, "Zoom to open");
  await new Promise((resolve) => setTimeout(resolve, 20));
  await app.stop();
  process.off("unhandledRejection", onUnhandled);
  assert.deepEqual(unhandled, []);
  rmSync(root, { recursive: true });
});

test("a meeting that cannot be recovered does not stop the loop", async () => {
  const root = recorderRoot("off");
  const dir = join(root, "20261216-1100-deadbeef");
  mkdirSync(dir);
  writeFileSync(join(dir, "meeting.json"), JSON.stringify({ id: "20261216-1100-deadbeef", recording: { state: "recording" } }));
  chmodSync(dir, 0o500);
  const { electron } = fakeElectron();
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error.message);
  process.on("unhandledRejection", onUnhandled);
  const app = startMeetingRecorder({
    electron, root, timeZone: "UTC",
    fetchCalendar: async () => calendarNow(),
    startRecording: fakeRecording([]),
    transcribe: async () => {},
  });
  await until(() => existsSync(join(root, "status.json")), "the first round");
  await app.stop();
  process.off("unhandledRejection", onUnhandled);
  chmodSync(dir, 0o700);
  assert.deepEqual(unhandled, []);
  rmSync(root, { recursive: true });
});

test("a failed stop from the menu is logged and quitting still removes the menu bar item", async () => {
  const root = recorderRoot("auto");
  const { electron, calls } = fakeElectron();
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error.message);
  process.on("unhandledRejection", onUnhandled);
  const app = startMeetingRecorder({
    electron, root, timeZone: "UTC",
    fetchCalendar: async () => calendarNow(),
    startRecording: () => ({
      started: Promise.resolve({ channels: ["mic"] }),
      onExit: () => {},
      stop: async () => {
        throw new Error("helper stop failed");
      },
    }),
    transcribe: async () => {},
  });
  await until(() => calls.menu.some((item) => item.label === "Stop recording"), "the Stop item");
  calls.menu.find((item) => item.label === "Stop recording").click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await app.stop().catch(() => {});
  process.off("unhandledRejection", onUnhandled);
  assert.deepEqual(unhandled, []);
  assert.equal(calls.destroyed, true);
  rmSync(root, { recursive: true });
});

test("a withdrawn question counts as skip even when Electron sends no close event", async () => {
  class SilentNotification extends FakeNotification {
    close() {
      this.closed = true;
    }
  }
  const answer = askWithNotification(MEETING, { Notification: SilentNotification, t: strings("en"), timeZone: "UTC" });
  withdraw(SilentNotification.last);
  assert.equal(SilentNotification.last.closed, true);
  assert.equal(await answer, "skip");
});

test("Stop never throws into Electron, even when the meetings folder cannot be written", async () => {
  FakeNotification.all = [];
  const root = recorderRoot("auto");
  const { electron, calls } = fakeElectron();
  const app = startMeetingRecorder({
    electron, root, timeZone: "UTC",
    fetchCalendar: async () => calendarNow(),
    startRecording: fakeRecording([]),
    transcribe: async () => {},
  });
  await until(() => calls.menu.some((item) => item.label === "Stop recording"), "the Stop item");
  await until(() => FakeNotification.all.length === 1, "the Recording notification");
  chmodSync(root, 0o500);
  try {
    assert.doesNotThrow(() => calls.menu.find((item) => item.label === "Stop recording").click());
    assert.doesNotThrow(() => FakeNotification.all[0].emit("action", {}, 0));
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    chmodSync(root, 0o700);
  }
  await app.stop().catch(() => {});
  rmSync(root, { recursive: true });
});

test("waits long enough for a large calendar", () => {
  // A Google calendar with years of history is about 20 MB and takes ~30 s.
  assert.ok(FETCH_TIMEOUT_MS >= 120_000);
});

test("the menu bar item uses a small template icon that follows the menu bar's colors", async () => {
  const root = recorderRoot("off");
  const { electron, calls } = fakeElectron();
  const app = startMeetingRecorder({
    electron, root, timeZone: "UTC",
    fetchCalendar: async () => calendarNow(),
    startRecording: fakeRecording([]),
    transcribe: async () => {},
  });
  await app.stop();
  assert.match(calls.icon, /trayTemplate\.png$/);
  assert.equal(existsSync(calls.icon), true);
  assert.equal(existsSync(calls.icon.replace(".png", "@2x.png")), true);
  assert.equal(calls.template, true);
  const { execFileSync } = await import("node:child_process");
  const size = execFileSync("/usr/bin/sips", ["-g", "pixelHeight", calls.icon], { encoding: "utf8" });
  assert.match(size, /pixelHeight: 11/);
  rmSync(root, { recursive: true });
});

test("a refresh request from the Meetings page reads the calendar at once", async () => {
  const root = recorderRoot("off");
  const { electron } = fakeElectron();
  let fetches = 0;
  const app = startMeetingRecorder({
    electron, root, timeZone: "UTC",
    fetchCalendar: async () => { fetches += 1; return calendarNow(); },
    startRecording: fakeRecording([]),
    transcribe: async () => {},
  });
  await until(() => fetches === 1, "the first read");
  await new Promise((resolve) => setTimeout(resolve, 50));
  writeFileSync(join(root, "refresh"), "");
  await until(() => fetches === 2, "a read right after the request");
  await app.stop();
  rmSync(root, { recursive: true });
});

test("Record now in the menu starts a recording titled by its time and says so", async () => {
  FakeNotification.all = [];
  const root = recorderRoot("off");
  const { electron, calls } = fakeElectron();
  const log = [];
  const app = startMeetingRecorder({
    electron, root, timeZone: "UTC",
    fetchCalendar: async () => calendarNow(),
    startRecording: fakeRecording(log),
    transcribe: async () => {},
  });
  await until(() => calls.menu.some((item) => item.label === "Record now"), "the Record now item");
  calls.menu.find((item) => item.label === "Record now").click();
  await until(() => log.includes("start"), "the recording to start");
  await until(() => FakeNotification.all.length === 1, "the Recording notification");
  assert.match(FakeNotification.all[0].options.title, /Meeting \d\d:\d\d/);
  await app.stop();
  rmSync(root, { recursive: true });
});

test("the menu shows the app's projects, refreshes on request, and a click opens one", async () => {
  const root = recorderRoot("off");
  const { electron, calls } = fakeElectron();
  let projects = [{ id: "ws:/w/a", label: "a" }];
  const opened = [];
  const app = startMeetingRecorder({
    electron, root, timeZone: "UTC",
    fetchCalendar: async () => calendarNow(),
    startRecording: fakeRecording([]),
    transcribe: async () => {},
    projects: () => projects,
    openProject: (id) => opened.push(id),
  });
  await until(() => calls.menu.some((item) => item.label === "a"), "the project item");
  projects = [{ id: "ws:/w/b", label: "b" }, { id: "ws:/w/a", label: "a" }];
  app.refreshMenu();
  assert.deepEqual(calls.menu.slice(-2).map((item) => item.label), ["b", "a"]);
  calls.menu.at(-2).click();
  assert.deepEqual(opened, ["ws:/w/b"]);
  await app.stop();
  rmSync(root, { recursive: true });
});
