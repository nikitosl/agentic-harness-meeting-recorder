/**
 * The recorder inside the Agentic Harness macOS app: native notifications
 * that ask "Record?", a menu bar item with the recording timer and Stop, Zoom
 * call detection, and a loop that drives src/recorder.mjs. The app passes its
 * Electron module in, so this file never imports Electron itself.
 */
import { execFile as execFileCallback } from "node:child_process";
import { nextMeeting } from "./scheduler.mjs";
import { createRecorder } from "./recorder.mjs";
import { startRecording } from "./helper.mjs";
import { DEFAULT_ROOT } from "./store.mjs";
import { transcribeMeeting } from "./transcribe-meeting.mjs";

/** How often the loop runs. */
export const TICK_MS = 30_000;
/** A question nobody answers is withdrawn after this long. */
const ASK_TIMEOUT_MS = 15 * 60_000;
const FETCH_TIMEOUT_MS = 20_000;

const RU = {
  record: "Записать",
  skip: "Пропустить",
  stop: "Остановить",
  askTitle: (title) => `Записать «${title}»?`,
  recordingTitle: (title) => `Записываю «${title}»`,
  people: (n) => {
    const mod10 = n % 10;
    const mod100 = n % 100;
    const word =
      mod10 === 1 && mod100 !== 11
        ? "участник"
        : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)
          ? "участника"
          : "участников";
    return `${n} ${word}`;
  },
  recordingNow: (clock) => `● Идёт запись · ${clock}`,
  notRecording: "Запись не идёт",
  stopRecording: "Остановить запись",
  openMeetings: "Открыть встречи",
  next: (title, time) => `Следующая: ${title}, ${time}`,
};

const EN = {
  record: "Record",
  skip: "Skip",
  stop: "Stop",
  askTitle: (title) => `Record “${title}”?`,
  recordingTitle: (title) => `Recording “${title}”`,
  people: (n) => `${n} ${n === 1 ? "participant" : "participants"}`,
  recordingNow: (clock) => `● Recording · ${clock}`,
  notRecording: "Not recording",
  stopRecording: "Stop recording",
  openMeetings: "Open meetings",
  next: (title, time) => `Next: ${title}, ${time}`,
};

/** Texts in Russian on a Russian system, in English otherwise. */
export const strings = (locale = "") => (String(locale).toLowerCase().startsWith("ru") ? RU : EN);

const time = (date, timeZone) =>
  new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone }).format(date);

function clock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const pad = (n) => String(n).padStart(2, "0");
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(total % 60)}` : `${pad(m)}:${pad(total % 60)}`;
}

/** Ask with a native notification; resolves "record" or "skip". */
export function askWithNotification(meeting, { Notification, t, timeZone, timeoutMs = ASK_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    const people = meeting.attendees?.length ? ` · ${t.people(meeting.attendees.length)}` : "";
    const notification = new Notification({
      title: t.askTitle(meeting.title),
      body: `Zoom · ${time(meeting.start, timeZone)}–${time(meeting.end, timeZone)}${people}`,
      actions: [{ type: "button", text: t.record }],
      closeButtonText: t.skip,
      timeoutType: "never",
    });
    let settled = false;
    const settle = (answer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(answer);
    };
    const timer = setTimeout(() => {
      notification.close();
      settle("skip");
    }, timeoutMs);
    notification.on("action", () => settle("record"));
    notification.on("click", () => settle("record"));
    notification.on("close", () => settle("skip"));
    notification.show();
  });
}

/** The calendar feed's text; errors never include the secret address. */
export async function fetchCalendarText(url, { fetch = globalThis.fetch } = {}) {
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(
      error?.name === "TimeoutError"
        ? "The calendar did not answer in time."
        : "The calendar could not be reached.",
    );
  }
  if (!response.ok) throw new Error(`The calendar answered ${response.status}.`);
  return response.text();
}

/** Whether a Zoom call is going on: Zoom runs CptHost only during a call. */
export function checkZoom({ execFile = execFileCallback } = {}) {
  return new Promise((resolve) => {
    execFile("/usr/bin/pgrep", ["-x", "CptHost"], (error) => resolve(!error));
  });
}

/** The tray menu as plain items; `action` names what a click does. */
export function trayMenu({ recording, next }, { now, t, timeZone }) {
  const items = recording
    ? [
        { label: t.recordingNow(clock(now - recording.startedAt)), enabled: false },
        { label: recording.title, enabled: false },
        { label: t.stopRecording, action: "stop" },
      ]
    : [{ label: t.notRecording, enabled: false }];
  items.push({ type: "separator" }, { label: t.openMeetings, action: "open" });
  if (next) items.push({ label: t.next(next.title, time(next.start, timeZone)), enabled: false });
  return items;
}

/**
 * Start the recorder in the app. `openMeetings` shows the Meetings page.
 * Returns `{ stop }`, which ends the loop and any recording.
 */
export function startMeetingRecorder({
  electron,
  openMeetings = () => {},
  root = DEFAULT_ROOT,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
}) {
  const { app, Menu, Notification, Tray, nativeImage, shell } = electron;
  const t = strings(app.getLocale());
  let state = { recording: null, meetings: [] };

  const tray = new Tray(nativeImage.createFromNamedImage("NSTouchBarRecordStartTemplate"));
  tray.setToolTip("Agentic Harness Meeting Recorder");

  let recorder;
  const render = () => {
    const now = new Date();
    const menu = trayMenu(
      { recording: state.recording, next: nextMeeting(state.meetings, now) },
      { now, t, timeZone },
    ).map(({ action, ...item }) => ({
      ...item,
      ...(action === "stop" ? { click: () => recorder.stop() } : {}),
      ...(action === "open" ? { click: openMeetings } : {}),
    }));
    tray.setContextMenu(Menu.buildFromTemplate(menu));
    tray.setTitle(state.recording ? clock(now - state.recording.startedAt) : "");
  };

  recorder = createRecorder({
    root,
    timeZone,
    fetchCalendar: (url) => fetchCalendarText(url),
    ask: (meeting) => askWithNotification(meeting, { Notification, t, timeZone }),
    notifyRecording: (meeting) => {
      const notification = new Notification({
        title: t.recordingTitle(meeting.title),
        actions: [{ type: "button", text: t.stop }],
      });
      notification.on("action", () => recorder.stop());
      notification.show();
    },
    openUrl: (url) => shell.openExternal(url),
    zoomActive: () => checkZoom(),
    startRecording,
    transcribe: (rootDir, id) => transcribeMeeting(rootDir, id),
    onChange: (next) => {
      state = next;
      render();
    },
  });

  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await recorder.tick(new Date());
    } catch (error) {
      console.error("meeting recorder:", error.message);
    } finally {
      running = false;
    }
  };
  // The timer in the menu bar moves every second while recording.
  const clockTimer = setInterval(() => state.recording && render(), 1000);
  const loop = setInterval(tick, TICK_MS);
  render();
  recorder.recover().then(tick);

  return {
    async stop() {
      clearInterval(loop);
      clearInterval(clockTimer);
      await recorder.stop();
      tray.destroy();
    },
  };
}
