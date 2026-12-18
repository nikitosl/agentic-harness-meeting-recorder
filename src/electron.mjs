/**
 * The recorder inside the Agentic Harness macOS app: native notifications
 * that ask "Record?", a menu bar item with the recording timer and Stop, Zoom
 * call detection, and a loop that drives src/recorder.mjs. The app passes its
 * Electron module in, so this file never imports Electron itself.
 */
import { execFile as execFileCallback } from "node:child_process";
import { watch } from "node:fs";
import { fileURLToPath } from "node:url";
import { nextMeeting } from "./scheduler.mjs";
import { createRecorder } from "./recorder.mjs";
import { startRecording } from "./helper.mjs";
import { DEFAULT_ROOT, ensureRoot } from "./store.mjs";
import { transcribeMeeting } from "./transcribe-meeting.mjs";

const TRAY_ICON = fileURLToPath(new URL("../assets/trayTemplate.png", import.meta.url));

/** How often the loop runs. */
export const TICK_MS = 30_000;
/** A question nobody answers is withdrawn after this long. */
const ASK_TIMEOUT_MS = 15 * 60_000;
/** A Google calendar with years of history is ~20 MB and takes ~30 s. */
export const FETCH_TIMEOUT_MS = 120_000;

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
  recordNow: "Записать сейчас",
  newSessionIn: "Новая сессия в",
  manualTitle: (time) => `Встреча ${time}`,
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
  recordNow: "Record now",
  newSessionIn: "New session in",
  manualTitle: (time) => `Meeting ${time}`,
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

/** Open questions and how to settle each as skipped. */
const questions = new WeakMap();

/**
 * Close a notification; an open question counts as skipped at once, since
 * Electron does not always send "close" for a notification closed in code.
 */
export function withdraw(notification) {
  notification.close();
  questions.get(notification)?.();
}

/** "Zoom · " or "Google Meet · " by the meeting's link; "" without one. */
function service(meeting) {
  if (meeting.zoomUrl) return "Zoom · ";
  return meeting.meetingUrl ? "Google Meet · " : "";
}

/**
 * Ask with a native notification; resolves "record" or "skip". The
 * notification stays in `keep` while it is open: Electron drops a
 * notification nothing refers to, and its buttons with it.
 */
export function askWithNotification(
  meeting,
  { Notification, t, timeZone, timeoutMs = ASK_TIMEOUT_MS, keep = new Set() },
) {
  return new Promise((resolve) => {
    const people = meeting.attendees?.length ? ` · ${t.people(meeting.attendees.length)}` : "";
    const notification = new Notification({
      title: t.askTitle(meeting.title),
      body: `${service(meeting)}${time(meeting.start, timeZone)}–${time(meeting.end, timeZone)}${people}`,
      actions: [{ type: "button", text: t.record }],
      closeButtonText: t.skip,
      timeoutType: "never",
    });
    keep.add(notification);
    let settled = false;
    const settle = (answer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      keep.delete(notification);
      questions.delete(notification);
      resolve(answer);
    };
    questions.set(notification, () => settle("skip"));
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
  const failed = (error) =>
    new Error(
      error?.name === "TimeoutError"
        ? "The calendar did not answer in time."
        : "The calendar could not be reached.",
    );
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (error) {
    throw failed(error);
  }
  if (!response.ok) throw new Error(`The calendar answered ${response.status}.`);
  try {
    return await response.text();
  } catch (error) {
    throw failed(error);
  }
}

/** Whether a Zoom call is going on: Zoom runs CptHost only during a call. */
export function checkZoom({ execFile = execFileCallback } = {}) {
  return new Promise((resolve) => {
    execFile("/usr/bin/pgrep", ["-x", "CptHost"], (error) => resolve(!error));
  });
}

/** The tray menu as plain items; `action` names what a click does. */
export function trayMenu({ recording, next, projects = [] }, { now, t, timeZone }) {
  const items = recording
    ? [
        { label: t.recordingNow(clock(now - recording.startedAt)), enabled: false },
        { label: recording.title, enabled: false },
        { label: t.stopRecording, action: "stop" },
      ]
    : [
        { label: t.notRecording, enabled: false },
        { label: t.recordNow, action: "recordNow" },
      ];
  items.push({ type: "separator" }, { label: t.openMeetings, action: "open" });
  if (next) items.push({ label: t.next(next.title, time(next.start, timeZone)), enabled: false });
  if (projects.length) {
    items.push({ type: "separator" }, { label: t.newSessionIn, enabled: false });
    for (const { id, label } of projects) items.push({ label, action: "project", id });
  }
  return items;
}

const log = (what, error) => console.error(`meeting recorder: ${what}:`, error?.message ?? error);

/**
 * Start the recorder in the app. `openMeetings` shows the Meetings page;
 * `projects()` lists the app's projects (`{id, label}`) for the menu and
 * `openProject(id)` starts a new session in one.
 * Returns `{ stop, notifications, refreshMenu }`: `stop()` ends the loop and
 * any recording and withdraws open notifications; `notifications` are the
 * ones held open; `refreshMenu()` rebuilds the menu.
 */
export function startMeetingRecorder({
  electron,
  openMeetings = () => {},
  projects = () => [],
  openProject = () => {},
  root = DEFAULT_ROOT,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
  fetchCalendar = (url) => fetchCalendarText(url),
  startRecording: record = startRecording,
  transcribe = (rootDir, id) => transcribeMeeting(rootDir, id),
}) {
  const { app, Menu, Notification, Tray, nativeImage, shell } = electron;
  const t = strings(app.getLocale());
  let state = { recording: null, meetings: [] };
  let stopped = false;
  const notifications = new Set();
  /** "Recording" notifications, closed when their recording ends. */
  const recordingNotices = new Set();
  const closeAll = (set) => {
    for (const notification of [...set]) {
      set.delete(notification);
      notifications.delete(notification);
      withdraw(notification);
    }
  };
  /** Stop from a click: never throws into Electron, even synchronously. */
  const stopFromClick = () =>
    Promise.resolve()
      .then(() => recorder.stop())
      .catch((error) => log("stop", error));

  // A template image: macOS draws it in the menu bar's own colors, light or
  // dark, at menu bar size; the @2x file is picked up for Retina screens.
  const icon = nativeImage.createFromPath(TRAY_ICON);
  icon.setTemplateImage(true);
  const tray = new Tray(icon);
  tray.setToolTip("Agentic Harness Meeting Recorder");

  let recorder;
  const render = () => {
    if (stopped) return;
    const now = new Date();
    const menu = trayMenu(
      { recording: state.recording, next: nextMeeting(state.meetings, now), projects: projects() },
      { now, t, timeZone },
    ).map(({ action, id, ...item }) => ({
      ...item,
      ...(action === "stop" ? { click: stopFromClick } : {}),
      ...(action === "open" ? { click: openMeetings } : {}),
      ...(action === "recordNow" ? { click: recordNowFromClick } : {}),
      ...(action === "project" ? { click: () => openProject(id) } : {}),
    }));
    tray.setContextMenu(Menu.buildFromTemplate(menu));
    tray.setTitle(state.recording ? clock(now - state.recording.startedAt) : "");
  };

  const notifyRecording = (meeting) => {
    if (stopped) return;
    const notification = new Notification({
      title: t.recordingTitle(meeting.title),
      actions: [{ type: "button", text: t.stop }],
    });
    notifications.add(notification);
    recordingNotices.add(notification);
    notification.on("action", stopFromClick);
    notification.on("close", () => {
      notifications.delete(notification);
      recordingNotices.delete(notification);
    });
    notification.show();
  };

  /** Record now, from the menu: a recording without a calendar event. */
  const recordNowFromClick = () =>
    Promise.resolve()
      .then(() => {
        const now = new Date();
        const title = t.manualTitle(time(now, timeZone));
        return recorder.recordNow(now, title).then((ok) => ok && notifyRecording({ title }));
      })
      .catch((error) => log("record now", error));

  recorder = createRecorder({
    root,
    timeZone,
    fetchCalendar,
    ask: async (meeting) => {
      if (stopped) return "skip";
      const answer = await askWithNotification(meeting, { Notification, t, timeZone, keep: notifications });
      // An answer to a question the app withdrew on quitting does nothing.
      return stopped ? "skip" : answer;
    },
    notifyRecording,
    openUrl: (url) => {
      Promise.resolve(shell.openExternal(url)).catch((error) => log("could not open Zoom", error));
    },
    zoomActive: () => checkZoom(),
    startRecording: record,
    transcribe,
    onChange: (next) => {
      state = next;
      if (!next.recording) closeAll(recordingNotices);
      render();
    },
  });

  /** The round in progress, if any; rounds never overlap. */
  let running = null;
  /** A round was asked for while one ran: run it right after. */
  let again = false;
  const tick = () => {
    if (stopped) return running;
    if (running) {
      again = true;
      return running;
    }
    running = recorder
      .tick(new Date())
      .catch((error) => log("round failed", error))
      .finally(() => {
        running = null;
        if (again) {
          again = false;
          tick();
        }
      });
    return running;
  };
  // The Meetings page's Refresh leaves a `refresh` file: start a round at
  // once instead of waiting for the next one.
  let watcher = null;
  try {
    ensureRoot(root);
    watcher = watch(root, (event, name) => {
      if (name === "refresh") tick();
    });
    watcher.on("error", (error) => log("cannot watch for refresh requests", error));
  } catch (error) {
    log("cannot watch for refresh requests", error);
  }
  // The timer in the menu bar moves every second while recording, and the
  // Meetings page's Live transcript switch is picked up as fast.
  const clockTimer = setInterval(() => {
    if (!state.recording) return;
    render();
    recorder.checkLive().catch((error) => log("could not switch the live transcript", error));
  }, 1000);
  const loop = setInterval(tick, TICK_MS);
  render();
  recorder
    .recover()
    .catch((error) => log("could not recover interrupted meetings", error))
    .then(tick);

  return {
    notifications,
    /** Rebuild the menu, say after the app's projects changed. */
    refreshMenu: render,
    async stop() {
      stopped = true;
      watcher?.close();
      clearInterval(loop);
      clearInterval(clockTimer);
      closeAll(notifications);
      closeAll(recordingNotices);
      // Let a round in progress finish first, so it cannot start a
      // recording after the one below has been stopped.
      try {
        await running;
        await recorder.stop();
      } finally {
        tray.destroy();
      }
    },
  };
}
