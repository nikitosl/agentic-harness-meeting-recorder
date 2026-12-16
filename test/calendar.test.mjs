import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { meetingsBetween, zoomLink } from "../src/calendar.mjs";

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
