/**
 * The recorder's loop, without Electron: read the calendar, offer or start a
 * recording when a Zoom meeting begins, stop it when the UI asks or the call
 * ends, and hand the audio to transcription. Everything that touches the
 * outside world comes in through `deps`, so the loop is tested with fakes;
 * src/electron.mjs supplies the real notifications, tray and helper.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { meetingsBetween } from "./calendar.mjs";
import { createLiveTranscript } from "./live.mjs";
import { OFFER_GRACE_MS, OFFER_LEAD_MS, dueActions } from "./scheduler.mjs";
import {
  clearRefresh,
  clearStop,
  createMeeting,
  readRecorderState,
  readRules,
  readSettings,
  refreshRequested,
  stopRequested,
  updateRecording,
  writeRecorderState,
  writeStatus,
  writeUpcoming,
} from "./store.mjs";

/** How often the calendar address is fetched again. */
export const CALENDAR_REFRESH_MS = 5 * 60_000;
/** How far ahead upcoming.json looks. */
const UPCOMING_MS = 24 * 3600_000;
/** Checks in a row without a Zoom call before a recording stops. */
const ZOOM_QUIET_CHECKS = 2;

/** An error message without the secret calendar address or any other URL. */
function redact(message, calendarUrl) {
  let text = String(message ?? "");
  if (calendarUrl) text = text.split(calendarUrl).join("<calendar address>");
  return text.replace(/https?:\/\/\S+/g, "<address>");
}

export function createRecorder({
  root,
  fetchCalendar,
  ask,
  notifyRecording = () => {},
  openUrl = () => {},
  zoomActive = async () => false,
  startRecording,
  transcribe,
  createLive = ({ root: rootDir, id }) => createLiveTranscript({ root: rootDir, id }),
  onChange = () => {},
  timeZone,
}) {
  let meetings = [];
  let calendar = { state: "missing", checkedAt: null, error: null };
  let fetchedAt = 0;
  let fetchedUrl = "";
  /** Counts calendar reads, so a slow answer to an older one is dropped. */
  let generation = 0;
  /** Counts rounds, so a round overtaken by a newer one stops. */
  let rounds = 0;
  let current = null;
  /** A recording being stopped; no other starts until it has. */
  let stopping = null;
  /** The clock of the latest tick, for answers that arrive between ticks. */
  let latest = new Date(0);
  const pending = new Set();
  const { handled } = readRecorderState(root);

  /** Track background work, so tests (and shutdown) can wait for it. */
  const track = (promise) => {
    const tracked = Promise.resolve(promise)
      .catch(() => {})
      .finally(() => pending.delete(tracked));
    pending.add(tracked);
    return tracked;
  };

  const handle = (meeting, now) => {
    handled.set(meeting.occurrenceId, now.toISOString());
    writeRecorderState(root, { handled });
  };

  const publish = (now) => {
    const recording = current
      ? { meetingId: current.id, startedAt: current.startedAt.toISOString() }
      : null;
    writeStatus(root, { calendar, recording }, { now });
    onChange({
      calendar,
      recording: current ? { id: current.id, title: current.meeting.title, startedAt: current.startedAt } : null,
      meetings,
    });
  };

  async function refreshCalendar(now, { calendarUrl }) {
    if (!calendarUrl) {
      meetings = [];
      fetchedUrl = "";
      generation += 1;
      calendar = { state: "missing", checkedAt: now.toISOString(), error: null };
      return;
    }
    if (calendarUrl === fetchedUrl && now - fetchedAt < CALENDAR_REFRESH_MS) return;
    const sameCalendar = calendarUrl === fetchedUrl;
    fetchedAt = +now;
    fetchedUrl = calendarUrl;
    const mine = ++generation;
    try {
      const ics = await fetchCalendar(calendarUrl);
      if (mine !== generation) return;
      meetings = meetingsBetween(ics, new Date(now - 3600_000), new Date(+now + UPCOMING_MS));
      calendar = { state: "ok", checkedAt: now.toISOString(), error: null };
    } catch (error) {
      if (mine !== generation) return;
      // A passing failure keeps the meetings already read; a new address that
      // fails must not leave the old calendar's meetings in charge.
      if (!sameCalendar) meetings = [];
      calendar = { state: "error", checkedAt: now.toISOString(), error: redact(error.message, calendarUrl) };
    }
  }

  /**
   * A meeting's mode: the user's choice for its series in meeting-rules.json,
   * else the mode for new meetings. "skip" and "hidden" mean "off".
   */
  const modeFor = (rules, mode) => (m) => {
    const rule = ruleFor(rules, m);
    if (rule === "skip" || rule === "hidden") return "off";
    if (rule) return rule;
    // The choices cannot be read and none were before: never record unasked.
    if (rules === null && mode === "auto") return "ask";
    return mode;
  };

  /** A meeting's choice: saved for any copy of it (see calendar.mjs), kept copy first. */
  const ruleFor = (rules, m) => {
    for (const uid of m.uids ?? [m.uid]) {
      const rule = rules?.get(uid);
      if (rule) return rule;
    }
    return undefined;
  };

  /** The rules file, or the last one read whole if it is broken now. */
  let lastRules = null;
  const currentRules = () => {
    const rules = readRules(root);
    if (rules) lastRules = rules;
    return rules ?? lastRules;
  };

  function writePlan(now, mode, rules) {
    const modeOf = modeFor(rules, mode);
    writeUpcoming(
      root,
      meetings
        .filter((m) => m.start >= now && m.start < +now + UPCOMING_MS)
        .map((m) => {
          const rule = ruleFor(rules, m) ?? null;
          const effective = modeOf(m);
          return {
            occurrenceId: m.occurrenceId,
            uid: m.uid,
            uids: m.uids ?? [m.uid],
            recurring: m.occurrenceId !== m.uid,
            title: m.title,
            start: m.start.toISOString(),
            end: m.end.toISOString(),
            zoomUrl: m.zoomUrl,
            meetingUrl: m.meetingUrl ?? m.zoomUrl ?? null,
            description: m.description ?? "",
            organizer: m.organizer ?? null,
            attendees: (m.attendees ?? []).map(({ name, email, status }) => ({ name, email, status })),
            attendeeCount: m.attendees?.length ?? 0,
            rule,
            plan:
              rule === "hidden"
                ? "hidden"
                : effective === "off" || handled.has(m.occurrenceId)
                  ? "skip"
                  : effective === "auto"
                    ? "record"
                    : "ask",
          };
        }),
    );
  }

  /** The UI's live request ends with the recording, however it ended. */
  const clearLiveRequest = (id) => rmSync(join(root, id, "live"), { force: true });

  /** Start recording; true when the helper started and nobody stopped it meanwhile. */
  async function begin(meeting, now) {
    if (current || stopping) return false;
    const { id, dir } = createMeeting(root, meeting, { now, timeZone });
    const recording = startRecording({ dir });
    const live = createLive({ root, id });
    recording.onChunk?.((chunk) => live.add(chunk));
    const entry = { id, meeting, recording, live, liveOn: false, startedAt: now, zoomSeen: false, quiet: 0 };
    // Settles once: a stop that comes during startup waits for it.
    entry.ready = Promise.resolve(recording.started).then(
      () => true,
      (error) => {
        if (current === entry) current = null;
        clearLiveRequest(id);
        updateRecording(root, id, { state: "failed", stoppedAt: now.toISOString(), error: error.message });
        return false;
      },
    );
    current = entry;
    recording.onExit((info) => {
      if (current !== entry || info.expected) return;
      current = null;
      clearLiveRequest(id);
      track(live.stop());
      updateRecording(root, id, { state: "failed", stoppedAt: new Date().toISOString(), error: info.error });
      publish(new Date());
    });
    const ok = await entry.ready;
    publish(now);
    return ok && current === entry;
  }

  function finish(now) {
    if (!current) return stopping ?? Promise.resolve();
    const { id, recording, ready, live } = current;
    current = null;
    clearStop(root, id);
    clearLiveRequest(id);
    publish(now);
    stopping = (async () => {
      if (!(await ready)) return live.stop();
      const result = await recording.stop();
      // The live draft is finished before the full transcription starts.
      await live.stop();
      if (!result.ok) {
        updateRecording(root, id, { state: "failed", stoppedAt: now.toISOString(), error: result.error });
        return;
      }
      updateRecording(root, id, { state: "transcribing", stoppedAt: now.toISOString() });
      track(transcribe(root, id));
    })().finally(() => {
      stopping = null;
    });
    return stopping;
  }

  /**
   * The meeting a late "record" answer still applies to, as the calendar has
   * it now, or null: recording was turned off, the calendar changed, the
   * meeting was removed or moved out of its offer window, or another
   * recording runs.
   */
  function stillWanted(meeting, calendarUrl) {
    const settings = readSettings(root);
    if (current || stopping || settings.calendarUrl !== calendarUrl) return null;
    const now = meetings.find((m) => m.occurrenceId === meeting.occurrenceId);
    if (!now || modeFor(currentRules(), settings.mode)(now) === "off") return null;
    const open =
      latest >= now.start - OFFER_LEAD_MS &&
      latest < Math.min(+now.end, +now.start + OFFER_GRACE_MS);
    return open ? now : null;
  }

  async function checkRecording(now) {
    const entry = current;
    if (stopRequested(root, entry.id)) return finish(now);
    const active = await zoomActive();
    // The recording may have been stopped while Zoom was being checked.
    if (current !== entry) return undefined;
    if (active) {
      entry.zoomSeen = true;
      entry.quiet = 0;
      return undefined;
    }
    if (entry.zoomSeen) {
      entry.quiet += 1;
      if (entry.quiet >= ZOOM_QUIET_CHECKS) return finish(now);
      return undefined;
    }
    // A call that never showed up in Zoom: stop at the scheduled end.
    if (entry.meeting.end && now > entry.meeting.end) return finish(now);
    return undefined;
  }

  return {
    /** One step of the loop; the app calls it every half minute or so. */
    async tick(now = new Date()) {
      latest = now;
      const round = ++rounds;
      const read = readSettings(root);
      // The Meetings page's Refresh: read the calendar now, not in 5 minutes.
      if (refreshRequested(root)) {
        clearRefresh(root);
        fetchedAt = 0;
      }
      // After each wait the round goes on only with what is true now: no
      // newer round has started, and the settings are read again. A new
      // calendar address is read by the next round, before anything is done.
      const fresh = () => {
        if (round !== rounds) return null;
        const settings = readSettings(root);
        return settings.calendarUrl === read.calendarUrl ? settings : null;
      };
      await refreshCalendar(now, read);
      if (!fresh()) return;
      if (current) await checkRecording(now);
      const settings = fresh();
      if (!settings) return;
      const rules = currentRules();
      for (const action of dueActions({
        meetings,
        now,
        mode: modeFor(rules, settings.mode),
        handled: new Set(handled.keys()),
        recording: Boolean(current || stopping),
      })) {
        const { meeting } = action;
        handle(meeting, now);
        if (action.type === "record") {
          track(begin(meeting, now).then((ok) => ok && notifyRecording(meeting)));
        } else {
          // The question may wait for the user; the loop goes on meanwhile.
          track(
            Promise.resolve(ask(meeting)).then(async (answer) => {
              const wanted = answer === "record" && stillWanted(meeting, settings.calendarUrl);
              if (!wanted) return;
              const link = wanted.meetingUrl ?? wanted.zoomUrl;
              if (link) openUrl(link);
              await begin(wanted, new Date(Math.max(+latest, Date.now())));
            }),
          );
        }
      }
      writePlan(now, settings.mode, rules);
      publish(now);
    },

    /**
     * Record now, for a call that is not in the calendar: a meeting without
     * a calendar event, titled `title`. It stops on Stop, or when a Zoom call
     * it saw ends; it has no scheduled end. False if a recording runs.
     */
    async recordNow(now = new Date(), title = "") {
      const occurrenceId = `manual-${now.toISOString()}`;
      return begin(
        { occurrenceId, uid: occurrenceId, title, start: now, end: null, zoomUrl: null, meetingUrl: null },
        now,
      );
    },

    /**
     * Turn the live transcript of the current recording on or off as the
     * Meetings page asks: it leaves an empty <id>/live file while it is
     * wanted. The app calls this every second or so.
     */
    async checkLive() {
      const entry = current;
      if (!entry || !(await entry.ready) || current !== entry) return;
      const wanted = existsSync(join(root, entry.id, "live"));
      if (wanted === entry.liveOn) return;
      entry.liveOn = wanted;
      entry.recording.setLive?.(wanted);
      entry.live.setEnabled(wanted);
    },

    /** Stop the current recording, as from the tray menu. */
    stop: (now = new Date()) => finish(now),

    /** Meetings left `recording` by a crash are transcribed with what was saved. */
    async recover() {
      if (!existsSync(root)) return;
      for (const id of readdirSync(root)) {
        const path = join(root, id, "meeting.json");
        if (!/^[\w-]+$/.test(id) || !existsSync(path)) continue;
        let meeting;
        try {
          meeting = JSON.parse(readFileSync(path, "utf8"));
        } catch {
          continue;
        }
        if (meeting.recording?.state !== "recording" && meeting.recording?.state !== "transcribing") continue;
        clearLiveRequest(id);
        updateRecording(root, id, { state: "transcribing", live: null });
        track(transcribe(root, id));
      }
    },

    /** Resolves when background work started so far has finished. */
    async idle() {
      while (pending.size) await Promise.all([...pending]);
    },

    get recording() {
      return current ? { id: current.id, title: current.meeting.title, startedAt: current.startedAt } : null;
    },
  };
}
