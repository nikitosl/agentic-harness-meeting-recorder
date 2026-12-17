import { test } from "node:test";
import assert from "node:assert/strict";
import { dueActions, nextMeeting } from "../src/scheduler.mjs";

const at = (time) => new Date(`2026-12-16T${time}:00+03:00`);
const meeting = (id, start, end, zoomUrl = "https://zoom.us/j/1") => ({
  occurrenceId: id,
  title: id,
  start: at(start),
  end: at(end),
  zoomUrl,
});
const SYNC = meeting("sync", "11:00", "11:45");
const LUNCH = meeting("lunch", "11:00", "12:00", null);

const run = (now, extra = {}) =>
  dueActions({
    meetings: [SYNC, LUNCH],
    now: at(now),
    mode: "ask",
    handled: new Set(),
    recording: false,
    ...extra,
  });

test("asks about a Zoom meeting from a minute before it starts", () => {
  assert.deepEqual(run("10:58"), []);
  assert.deepEqual(run("10:59"), [{ type: "ask", meeting: SYNC }]);
  assert.deepEqual(run("11:10"), [{ type: "ask", meeting: SYNC }]);
});

test("stops offering a meeting 15 minutes after its start", () => {
  assert.deepEqual(run("11:15"), []);
});

test("offers every calendar event, with or without a meeting link", () => {
  assert.deepEqual(run("11:01", { handled: new Set(["sync"]) }), [{ type: "ask", meeting: LUNCH }]);
});

test("asks once: a meeting already asked, skipped or recorded is not offered again", () => {
  assert.deepEqual(run("11:01", { handled: new Set(["sync", "lunch"]) }), []);
});

test("records without asking in auto mode and does nothing when offers are off", () => {
  assert.deepEqual(run("11:00", { mode: "auto" }), [{ type: "record", meeting: SYNC }]);
  assert.deepEqual(run("11:00", { mode: "off" }), []);
});

test("does not start or offer a second recording while one is running", () => {
  assert.deepEqual(run("11:00", { recording: true }), []);
  assert.deepEqual(run("11:00", { recording: true, mode: "auto" }), []);
});

test("offers only the earliest of meetings that start together", () => {
  const other = meeting("other", "11:02", "11:30");
  const actions = dueActions({
    meetings: [other, SYNC],
    now: at("11:03"),
    mode: "auto",
    handled: new Set(),
    recording: false,
  });
  assert.deepEqual(actions, [{ type: "record", meeting: SYNC }]);
});

test("nextMeeting is the next event that has not started, with or without a link", () => {
  const later = meeting("later", "14:00", "15:00");
  const call = meeting("call", "13:00", "13:30", null);
  assert.equal(nextMeeting([SYNC, LUNCH, later, call], at("11:05")), call);
  assert.equal(nextMeeting([SYNC], at("12:00")), null);
});
