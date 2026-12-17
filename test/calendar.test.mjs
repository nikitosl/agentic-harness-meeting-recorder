import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { meetingLink, meetingsBetween, withoutDistantEvents, zoomLink } from "../src/calendar.mjs";

const ICS = readFileSync(new URL("./fixtures/google.ics", import.meta.url), "utf8");
const DAY = [new Date("2026-12-16T00:00:00+03:00"), new Date("2026-12-17T00:00:00+03:00")];

test("zoomLink finds a Zoom meeting link in any of the texts", () => {
  assert.equal(zoomLink("Join: https://us02web.zoom.us/j/123?pwd=a b"), "https://us02web.zoom.us/j/123?pwd=a");
  assert.equal(zoomLink(undefined, "https://zoom.us/my/room-1."), "https://zoom.us/my/room-1");
  assert.equal(zoomLink("https://meet.google.com/abc"), null);
  assert.equal(zoomLink("https://evilzoom.us/j/1"), null);
});

test("lists the day's timed meetings in order, without cancelled or all-day ones", () => {
  const titles = meetingsBetween(ICS, ...DAY).map((m) => m.title);
  assert.deepEqual(titles, ["Синк по Agentic Harness", "Дейли команды (перенос)", "Обед"]);
});

test("reads title, time in the event's time zone, Zoom link, organizer and attendees", () => {
  const [sync] = meetingsBetween(ICS, ...DAY);
  assert.equal(sync.start.toISOString(), "2026-12-16T08:00:00.000Z");
  assert.equal(sync.end.toISOString(), "2026-12-16T08:45:00.000Z");
  assert.equal(sync.zoomUrl, "https://us02web.zoom.us/j/1234567890?pwd=abc");
  assert.deepEqual(sync.organizer, { name: "Nikita A", email: "nikita@example.com" });
  assert.deepEqual(sync.attendees, [
    { name: "Nikita A", email: "nikita@example.com", status: "accepted" },
    { name: "Olga S", email: "olga@example.com", status: "needs-action" },
    { name: "", email: "ivan@example.com", status: "accepted" },
  ]);
});

test("turns Google's HTML description into plain text", () => {
  const [sync] = meetingsBetween(ICS, ...DAY);
  assert.equal(
    sync.description,
    "Повестка:\n1. Запись встреч\n2. Календарь & Zoom\n\nJoin Zoom Meeting\nhttps://us02web.zoom.us/j/1234567890?pwd=abc",
  );
});

test("expands a recurring meeting, applies moves and skips excluded dates", () => {
  const week = meetingsBetween(ICS, new Date("2026-12-14T00:00:00+03:00"), new Date("2026-12-21T00:00:00+03:00"))
    .filter((m) => m.uid === "daily-1@google.com");
  assert.deepEqual(
    week.map((m) => [m.title, m.start.toISOString()]),
    [
      ["Дейли команды", "2026-12-14T07:00:00.000Z"],
      ["Дейли команды (перенос)", "2026-12-16T09:30:00.000Z"],
    ],
  );
});

test("gives every occurrence of a series its own stable id", () => {
  const week = meetingsBetween(ICS, new Date("2026-12-14T00:00:00+03:00"), new Date("2026-12-21T00:00:00+03:00"));
  const ids = week.map((m) => m.occurrenceId);
  assert.equal(new Set(ids).size, ids.length);
  const again = meetingsBetween(ICS, new Date("2026-12-14T00:00:00+03:00"), new Date("2026-12-21T00:00:00+03:00"));
  assert.deepEqual(again.map((m) => m.occurrenceId), ids);
});

test("refuses a page that is not a calendar feed", () => {
  assert.throws(() => meetingsBetween("<html>Sign in</html>", ...DAY), /did not return an iCalendar feed/);
});

const feed = (...events) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", ...events.flat(), "END:VCALENDAR"].join("\r\n");
const vevent = (...lines) => ["BEGIN:VEVENT", "DTSTAMP:20261201T000000Z", ...lines, "END:VEVENT"];

test("includes an occurrence moved into the window from a later date", () => {
  const ics = feed(
    vevent("UID:s", "SUMMARY:Daily", "DTSTART:20261215T100000Z", "DTEND:20261215T103000Z", "RRULE:FREQ=DAILY;COUNT=6", "LOCATION:https://zoom.us/j/1"),
    vevent("UID:s", "SUMMARY:Daily moved", "RECURRENCE-ID:20261220T100000Z", "DTSTART:20261216T120000Z", "DTEND:20261216T123000Z"),
  );
  const day = meetingsBetween(ics, new Date("2026-12-16T00:00:00Z"), new Date("2026-12-17T00:00:00Z"));
  assert.deepEqual(day.map((m) => [m.title, m.start.toISOString()]), [
    ["Daily", "2026-12-16T10:00:00.000Z"],
    ["Daily moved", "2026-12-16T12:00:00.000Z"],
  ]);
  const later = meetingsBetween(ics, new Date("2026-12-20T00:00:00Z"), new Date("2026-12-21T00:00:00Z"));
  assert.deepEqual(later, []);
});

test("keeps an occurrence's id when it is moved again", () => {
  const moved = (start) =>
    feed(
      vevent("UID:s", "SUMMARY:Daily", "DTSTART:20261215T100000Z", "DTEND:20261215T103000Z", "RRULE:FREQ=DAILY;COUNT=3"),
      vevent("UID:s", "SUMMARY:Daily", "RECURRENCE-ID:20261216T100000Z", `DTSTART:${start}`, "DTEND:20261216T170000Z"),
    );
  const range = [new Date("2026-12-16T00:00:00Z"), new Date("2026-12-17T00:00:00Z")];
  const [first] = meetingsBetween(moved("20261216T120000Z"), ...range);
  const [second] = meetingsBetween(moved("20261216T130000Z"), ...range);
  assert.equal(first.occurrenceId, "s/2026-12-16T10:00:00.000Z");
  assert.equal(second.occurrenceId, first.occurrenceId);
});

test("a single meeting keeps its id when its time changes", () => {
  const single = (start) => feed(vevent("UID:one", "SUMMARY:One", `DTSTART:${start}`, "DTEND:20261216T170000Z"));
  const range = [new Date("2026-12-16T00:00:00Z"), new Date("2026-12-17T00:00:00Z")];
  assert.equal(meetingsBetween(single("20261216T120000Z"), ...range)[0].occurrenceId, "one");
  assert.equal(meetingsBetween(single("20261216T130000Z"), ...range)[0].occurrenceId, "one");
});

test("converts a time zone the feed does not describe instead of reading it as local time", () => {
  const ics = feed(vevent("UID:ny", "SUMMARY:NY", "DTSTART;TZID=America/New_York:20261216T110000", "DTEND;TZID=America/New_York:20261216T120000"));
  const [ny] = meetingsBetween(ics, new Date("2026-12-16T00:00:00Z"), new Date("2026-12-17T00:00:00Z"));
  assert.equal(ny.start.toISOString(), "2026-12-16T16:00:00.000Z");
  assert.equal(ny.end.toISOString(), "2026-12-16T17:00:00.000Z");
});

test("skips an event in an unknown time zone and says so", () => {
  const ics = feed(
    vevent("UID:bad", "SUMMARY:Bad", "DTSTART;TZID=Russian Standard Time:20261216T110000", "DTEND;TZID=Russian Standard Time:20261216T120000"),
    vevent("UID:ok", "SUMMARY:Ok", "DTSTART:20261216T110000Z", "DTEND:20261216T120000Z"),
  );
  const warnings = [];
  const meetings = meetingsBetween(ics, new Date("2026-12-16T00:00:00Z"), new Date("2026-12-17T00:00:00Z"), {
    onWarning: (message) => warnings.push(message),
  });
  assert.deepEqual(meetings.map((m) => m.title), ["Ok"]);
  assert.match(warnings[0], /Russian Standard Time/);
  assert.match(warnings[0], /Bad/);
});

test("a recurring meeting in a time zone the feed does not describe gets the right time", () => {
  const ics = feed(
    vevent("UID:w", "SUMMARY:Weekly NY", "DTSTART;TZID=America/New_York:20261202T110000", "DTEND;TZID=America/New_York:20261202T113000", "RRULE:FREQ=WEEKLY"),
  );
  const [weekly] = meetingsBetween(ics, new Date("2026-12-16T00:00:00Z"), new Date("2026-12-17T00:00:00Z"));
  assert.equal(weekly.start.toISOString(), "2026-12-16T16:00:00.000Z");
  assert.equal(weekly.end.toISOString(), "2026-12-16T16:30:00.000Z");
  assert.equal(weekly.occurrenceId, "w/2026-12-16T16:00:00.000Z");
});

test("a recurring meeting in an unknown time zone is skipped with a warning", () => {
  const ics = feed(
    vevent("UID:r", "SUMMARY:Weekly bad", "DTSTART;TZID=Russian Standard Time:20261202T110000", "DTEND;TZID=Russian Standard Time:20261202T113000", "RRULE:FREQ=WEEKLY"),
  );
  const warnings = [];
  const meetings = meetingsBetween(ics, new Date("2026-12-16T00:00:00Z"), new Date("2026-12-17T00:00:00Z"), {
    onWarning: (message) => warnings.push(message),
  });
  assert.deepEqual(meetings, []);
  assert.match(warnings[0], /Russian Standard Time/);
});

const uids = (ics) => [...ics.matchAll(/^UID:(.*)$/gm)].map((m) => m[1].trim());
const WINDOW = [new Date("2026-12-16T00:00:00Z"), new Date("2026-12-17T00:00:00Z")];

test("drops one-off events far from the window before parsing, keeps the rest", () => {
  const ics = feed(
    ["BEGIN:VTIMEZONE", "TZID:Europe/Moscow", "BEGIN:STANDARD", "DTSTART:19700101T000000", "TZOFFSETFROM:+0300", "TZOFFSETTO:+0300", "END:STANDARD", "END:VTIMEZONE"],
    vevent("UID:old", "DTSTART:20190301T100000Z", "DTEND:20190301T110000Z"),
    vevent("UID:today", "DTSTART;TZID=Europe/Moscow:20261216T110000", "DTEND;TZID=Europe/Moscow:20261216T120000"),
    vevent("UID:next-year", "DTSTART:20271216T100000Z", "DTEND:20271216T110000Z"),
    vevent("UID:series", "DTSTART:20200106T090000Z", "DTEND:20200106T093000Z", "RRULE:FREQ=WEEKLY"),
  );
  const kept = withoutDistantEvents(ics, ...WINDOW);
  assert.deepEqual(uids(kept), ["today", "series"]);
  assert.match(kept, /BEGIN:VTIMEZONE/);
});

test("drops a series that ended before the window, keeps one still running", () => {
  const ics = feed(
    vevent("UID:ended", "DTSTART:20200106T090000Z", "DTEND:20200106T093000Z", "RRULE:FREQ=WEEKLY;UNTIL=20210101T000000Z"),
    vevent("UID:running", "DTSTART:20200106T090000Z", "DTEND:20200106T093000Z", "RRULE:FREQ=WEEKLY;UNTIL=20301231T000000Z"),
  );
  assert.deepEqual(uids(withoutDistantEvents(ics, ...WINDOW)), ["running"]);
});

test("keeps a moved occurrence whose new or original date is in the window", () => {
  const ics = feed(
    vevent("UID:s", "DTSTART:20261201T100000Z", "DTEND:20261201T103000Z", "RRULE:FREQ=DAILY"),
    vevent("UID:s", "RECURRENCE-ID:20261220T100000Z", "DTSTART:20261216T120000Z", "DTEND:20261216T123000Z", "SUMMARY:moved in"),
    vevent("UID:s", "RECURRENCE-ID:20261216T100000Z", "DTSTART:20261230T120000Z", "DTEND:20261230T123000Z", "SUMMARY:moved out"),
    vevent("UID:s", "RECURRENCE-ID:20261205T100000Z", "DTSTART:20261205T120000Z", "DTEND:20261205T123000Z", "SUMMARY:past"),
  );
  const kept = withoutDistantEvents(ics, ...WINDOW);
  assert.match(kept, /moved in/);
  assert.match(kept, /moved out/);
  assert.doesNotMatch(kept, /SUMMARY:past/);
  const titles = meetingsBetween(ics, ...WINDOW).map((m) => `${m.title} ${m.start.toISOString()}`);
  assert.deepEqual(meetingsBetween(kept, ...WINDOW).map((m) => `${m.title} ${m.start.toISOString()}`), titles);
});

test("reads a start time folded onto the next line", () => {
  const ics = feed(vevent("UID:folded", "DTSTART;TZID=Europe/Mos", " cow:20190301T100000", "DTEND:20190301T110000Z"));
  assert.deepEqual(uids(withoutDistantEvents(ics, ...WINDOW)), []);
});

test("a feed with years of past meetings is read quickly", () => {
  const past = Array.from({ length: 30000 }, (_, i) =>
    vevent(`UID:past-${i}`, `DTSTART:2019${String((i % 12) + 1).padStart(2, "0")}10T100000Z`, "DTEND:20190110T110000Z", `DESCRIPTION:${"x".repeat(400)}`),
  );
  const ics = feed(...past, vevent("UID:now", "SUMMARY:Now", "DTSTART:20261216T100000Z", "DTEND:20261216T110000Z", "LOCATION:https://zoom.us/j/1"));
  const started = Date.now();
  const meetings = meetingsBetween(ics, ...WINDOW);
  assert.deepEqual(meetings.map((m) => m.title), ["Now"]);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test("reads property names in any case, as RFC 5545 allows", () => {
  const ics = feed(
    ["BEGIN:VEVENT", "uid:lower-today", "dtstamp:20261201T000000Z", "summary:Today", "dtstart:20261216T100000Z", "dtend:20261216T110000Z", "END:VEVENT"],
    ["begin:vevent", "uid:lower-series", "dtstamp:20261201T000000Z", "summary:Daily", "dtstart:20200101T090000Z", "dtend:20200101T093000Z", "rrule:FREQ=DAILY", "end:vevent"],
  );
  assert.deepEqual(meetingsBetween(ics, ...WINDOW).map((m) => m.title).sort(), ["Daily", "Today"]);
});

test("drops a series whose last repeat (COUNT) was long before the window, keeps one still repeating", () => {
  const ics = feed(
    vevent("UID:counted-out", "DTSTART:20200106T090000Z", "DTEND:20200106T093000Z", "RRULE:FREQ=WEEKLY;COUNT=10"),
    vevent("UID:counted-in", "DTSTART:20261201T090000Z", "DTEND:20261201T093000Z", "RRULE:FREQ=DAILY;COUNT=30"),
    vevent("UID:yearly", "DTSTART:20101216T090000Z", "DTEND:20101216T093000Z", "RRULE:FREQ=YEARLY;COUNT=20"),
  );
  assert.deepEqual(uids(withoutDistantEvents(ics, ...WINDOW)), ["counted-in", "yearly"]);
});

test("a feed with thousands of finished series is read quickly", () => {
  const past = Array.from({ length: 30000 }, (_, i) =>
    vevent(`UID:done-${i}`, "DTSTART:20190110T100000Z", "DTEND:20190110T110000Z", "RRULE:FREQ=DAILY;COUNT=1", `DESCRIPTION:${"x".repeat(400)}`),
  );
  const ics = feed(...past, vevent("UID:now", "SUMMARY:Now", "DTSTART:20261216T100000Z", "DTEND:20261216T110000Z"));
  const started = Date.now();
  assert.deepEqual(meetingsBetween(ics, ...WINDOW).map((m) => m.title), ["Now"]);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test("a feed cut off in the middle is filtered in linear time", () => {
  const cut = `BEGIN:VCALENDAR\r\n${"BEGIN:VEVENT\r\nUID:x\r\nDTSTART:20190110T100000Z\r\n".repeat(60000)}`;
  const started = Date.now();
  withoutDistantEvents(cut, ...WINDOW);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});

test("the same meeting kept as several series in the feed is listed once", () => {
  const copy = (uid) =>
    vevent(`UID:${uid}`, "SUMMARY:Standup", "DTSTART:20261013T070000Z", "DTEND:20261013T071500Z", "RRULE:FREQ=WEEKLY;BYDAY=TU,WE,TH,FR", "LOCATION:https://zoom.us/j/7");
  const ics = feed(copy("a"), copy("b"), copy("c"), vevent("UID:other", "SUMMARY:Standup", "DTSTART:20261216T070000Z", "DTEND:20261216T071500Z", "LOCATION:https://zoom.us/j/8"));
  const meetings = meetingsBetween(ics, ...WINDOW);
  assert.deepEqual(meetings.map((m) => m.zoomUrl), ["https://zoom.us/j/7", "https://zoom.us/j/8"]);
  const reversed = feed(copy("c"), copy("b"), copy("a"));
  assert.equal(meetingsBetween(reversed, ...WINDOW)[0].occurrenceId, meetings[0].occurrenceId);
});

test("keeps a COUNT series whose BY rules can spread repeats over years", () => {
  const ics = feed(
    vevent("UID:january", "SUMMARY:January", "DTSTART:20250116T100000Z", "DTEND:20250116T110000Z", "RRULE:FREQ=MONTHLY;COUNT=2;BYMONTH=1"),
    vevent("UID:weekday", "DTSTART:20250117T100000Z", "DTEND:20250117T110000Z", "RRULE:FREQ=WEEKLY;WKST=MO;COUNT=1;BYDAY=FR"),
  );
  const window = [new Date("2026-01-16T00:00:00Z"), new Date("2026-01-17T00:00:00Z")];
  assert.deepEqual(uids(withoutDistantEvents(ics, ...window)), ["january"]);
  assert.deepEqual(meetingsBetween(ics, ...window).map((m) => m.title), ["January"]);
});

test("meetingLink finds a Zoom or a Google Meet link, Zoom first", () => {
  assert.equal(meetingLink("Join: https://meet.google.com/abc-defg-hij"), "https://meet.google.com/abc-defg-hij");
  assert.equal(meetingLink("https://meet.google.com/abc-defg-hij", "https://zoom.us/j/5"), "https://zoom.us/j/5");
  assert.equal(meetingLink("lunch", null), null);
});

test("reads the Google Meet link Google puts in its own property", () => {
  const ics = feed(vevent("UID:meet", "SUMMARY:Legal", "DTSTART:20261216T100000Z", "DTEND:20261216T110000Z", "X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij"));
  const [meeting] = meetingsBetween(ics, ...WINDOW);
  assert.equal(meeting.zoomUrl, null);
  assert.equal(meeting.meetingUrl, "https://meet.google.com/abc-defg-hij");
});

test("an event without any meeting link is still listed", () => {
  const ics = feed(vevent("UID:lunch", "SUMMARY:Lunch", "DTSTART:20261216T100000Z", "DTEND:20261216T110000Z"));
  const [meeting] = meetingsBetween(ics, ...WINDOW);
  assert.equal(meeting.title, "Lunch");
  assert.equal(meeting.meetingUrl, null);
});

test("different Google Meet calls at the same time and with the same title stay apart", () => {
  const call = (uid, link) =>
    vevent(`UID:${uid}`, "SUMMARY:1:1", "DTSTART:20261216T100000Z", "DTEND:20261216T103000Z", `X-GOOGLE-CONFERENCE:${link}`);
  const ics = feed(call("a", "https://meet.google.com/aaa-aaaa-aaa"), call("b", "https://meet.google.com/bbb-bbbb-bbb"), call("c", "https://meet.google.com/aaa-aaaa-aaa"));
  assert.deepEqual(
    meetingsBetween(ics, ...WINDOW).map((m) => [m.meetingUrl, m.uids]),
    [
      ["https://meet.google.com/aaa-aaaa-aaa", ["a", "c"]],
      ["https://meet.google.com/bbb-bbbb-bbb", ["b"]],
    ],
  );
});

test("events without a link are never merged by time and title alone", () => {
  const lunch = (uid) => vevent(`UID:${uid}`, "SUMMARY:Lunch", "DTSTART:20261216T100000Z", "DTEND:20261216T110000Z");
  assert.deepEqual(meetingsBetween(feed(lunch("a"), lunch("b")), ...WINDOW).map((m) => m.uid), ["a", "b"]);
});
