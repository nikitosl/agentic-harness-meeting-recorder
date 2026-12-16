import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { askWithNotification, checkZoom, fetchCalendarText, strings, trayMenu } from "../src/electron.mjs";

const MEETING = {
  title: "Синк",
  start: new Date("2026-12-16T08:00:00Z"),
  end: new Date("2026-12-16T08:45:00Z"),
  zoomUrl: "https://zoom.us/j/1",
  attendees: [{}, {}, {}],
};

class FakeNotification extends EventEmitter {
  static last = null;
  constructor(options) {
    super();
    this.options = options;
    FakeNotification.last = this;
  }
  show() {
    this.shown = true;
  }
  close() {
    this.closed = true;
  }
}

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

test("the tray menu without a recording says so", () => {
  const menu = trayMenu({ recording: null, next: null }, { now: new Date(), t: strings("ru"), timeZone: "UTC" });
  assert.deepEqual(menu.map((item) => item.label ?? item.type), ["Запись не идёт", "separator", "Открыть встречи"]);
});
