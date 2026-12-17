/**
 * The files the recorder shares with the Agentic Harness UI under
 * ~/.agentic-harness/meetings/, as described in docs/contract.md. Every JSON
 * file is written to a temporary file first and renamed into place.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MODES } from "./scheduler.mjs";

export const DEFAULT_ROOT = join(homedir(), ".agentic-harness", "meetings");

const MEETING_ID = /^[\w-]+$/;
/** How long a meeting stays in the handled list, so it is not asked about again. */
const HANDLED_TTL_MS = 2 * 24 * 3600_000;

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

/** Write `data` as JSON to `path` through a temporary file and a rename. */
export function writeJsonAtomic(path, data, { mode = 0o644 } = {}) {
  const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * Create the meetings folder readable by its owner only. settings.json in it
 * holds the secret calendar address and is written by the UI through the
 * Agent Server with whatever mode that gives it; a private folder keeps other
 * users of the Mac out regardless.
 */
export function ensureRoot(root) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if ((statSync(root).mode & 0o077) !== 0) chmodSync(root, 0o700);
}

/** Throws unless `id` is a meeting id, which can never leave the folder. */
export function assertMeetingId(id) {
  if (!MEETING_ID.test(id)) throw new Error(`Invalid meeting id: ${id}`);
}

/** The folder of meeting `id`: the id is checked before the disk is touched. */
function meetingDir(root, id) {
  assertMeetingId(id);
  ensureRoot(root);
  return join(root, id);
}

const pad = (n) => String(n).padStart(2, "0");

/** `YYYYMMDD-HHMM-<8 hex>`: local start time and a hash of the occurrence. */
export function meetingId(meeting, { timeZone } = {}) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(meeting.start)
      .map((p) => [p.type, p.value]),
  );
  const hash = createHash("sha1").update(meeting.occurrenceId).digest("hex").slice(0, 8);
  return `${parts.year}${parts.month}${parts.day}-${pad(parts.hour)}${parts.minute}-${hash}`;
}

/** Start a meeting folder with meeting.json in the `recording` state. */
export function createMeeting(root, meeting, { now = new Date(), timeZone } = {}) {
  ensureRoot(root);
  let id = meetingId(meeting, { timeZone });
  // A second recording of the same occurrence gets its own folder.
  for (let n = 2; existsSync(join(root, id)); n += 1) {
    id = `${meetingId(meeting, { timeZone })}-${n}`;
  }
  const dir = meetingDir(root, id);
  mkdirSync(dir);
  writeJsonAtomic(join(dir, "meeting.json"), {
    schema: 1,
    id,
    occurrenceId: meeting.occurrenceId,
    title: meeting.title,
    start: meeting.start.toISOString(),
    // A recording started with "Record now" has no scheduled end.
    end: meeting.end ? meeting.end.toISOString() : null,
    zoomUrl: meeting.zoomUrl ?? null,
    meetingUrl: meeting.meetingUrl ?? meeting.zoomUrl ?? null,
    location: meeting.location ?? "",
    description: meeting.description ?? "",
    organizer: meeting.organizer ?? null,
    attendees: meeting.attendees ?? [],
    recording: { state: "recording", startedAt: now.toISOString(), stoppedAt: null, error: null },
  });
  return { id, dir };
}

/** Merge `patch` into meeting.json's `recording`. */
export function updateRecording(root, id, patch) {
  const path = join(meetingDir(root, id), "meeting.json");
  const meeting = readJson(path, null);
  if (!meeting) throw new Error(`No meeting ${id}`);
  writeJsonAtomic(path, { ...meeting, recording: { ...meeting.recording, ...patch } });
}

export function writeStatus(root, status, { now = new Date() } = {}) {
  ensureRoot(root);
  writeJsonAtomic(join(root, "status.json"), { ...status, updatedAt: now.toISOString() });
}

export function writeUpcoming(root, upcoming) {
  ensureRoot(root);
  writeJsonAtomic(join(root, "upcoming.json"), upcoming);
}

/**
 * Mode and calendar address. The address is a credential, so the file is
 * made readable by its owner only whenever it is read.
 */
export function readSettings(root) {
  ensureRoot(root);
  const path = join(root, "settings.json");
  if (existsSync(path) && (statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
  const raw = readJson(path, {});
  const settings = raw && typeof raw === "object" ? raw : {};
  return {
    mode: MODES.includes(settings.mode) ? settings.mode : "ask",
    calendarUrl: typeof settings.calendarUrl === "string" ? settings.calendarUrl.trim() : "",
  };
}

/** Meetings already asked about, skipped or recorded, with when that happened. */
export function readRecorderState(root, { now = new Date() } = {}) {
  ensureRoot(root);
  const raw = readJson(join(root, "recorder-state.json"), {});
  const handled = new Map(
    Object.entries(raw?.handled ?? {}).filter(
      ([, at]) => now - new Date(at) < HANDLED_TTL_MS,
    ),
  );
  return { handled };
}

export function writeRecorderState(root, { handled }) {
  ensureRoot(root);
  const entries = handled instanceof Map ? [...handled] : Object.entries(handled);
  writeJsonAtomic(join(root, "recorder-state.json"), { handled: Object.fromEntries(entries) });
}

export const stopRequested = (root, id) => existsSync(join(meetingDir(root, id), "stop"));

/** What the user chose for a meeting, applied to every meeting of its series. */
export const RULE_MODES = ["ask", "auto", "skip", "hidden"];

/**
 * The Meetings page's choices per meeting, keyed by the calendar UID (one
 * UID covers a whole series): `{ [uid]: { mode, title } }` in
 * meeting-rules.json. Entries with an unknown mode are ignored; a file that
 * cannot be read gives null.
 */
export function readRules(root) {
  const path = join(root, "meeting-rules.json");
  if (!existsSync(path)) return new Map();
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // Unreadable: the caller decides; lifting every choice would not be safe.
    return null;
  }
  const rules = new Map();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  for (const [uid, rule] of Object.entries(raw)) {
    if (rule && RULE_MODES.includes(rule.mode)) rules.set(uid, rule.mode);
  }
  return rules;
}

/** The Meetings page asks for the calendar to be read again now. */
export const refreshRequested = (root) => existsSync(join(root, "refresh"));

export function clearRefresh(root) {
  rmSync(join(root, "refresh"), { force: true });
}

export function clearStop(root, id) {
  rmSync(join(meetingDir(root, id), "stop"), { force: true });
}
