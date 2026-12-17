/**
 * When to offer or start a recording. Pure: the caller passes the clock, the
 * meetings and what has already been handled, and marks what it acts on.
 */

/** How long before the start a meeting is offered. */
export const OFFER_LEAD_MS = 60_000;
/** How long after the start a meeting is still offered, for late joiners. */
export const OFFER_GRACE_MS = 15 * 60_000;

/** Modes: "ask" sends a question, "auto" records at once, "off" does nothing. */
export const MODES = ["ask", "auto", "off"];

/**
 * Actions for this moment: at most one, for the earliest due Zoom meeting.
 * `mode` is one mode for every meeting, or a function giving each its own.
 */
export function dueActions({ meetings, now, mode, handled, recording }) {
  if (recording) return [];
  const modeOf = typeof mode === "function" ? mode : () => mode;
  const due = meetings
    .filter(
      (m) =>
        m.zoomUrl &&
        modeOf(m) !== "off" &&
        !handled.has(m.occurrenceId) &&
        now >= m.start - OFFER_LEAD_MS &&
        now < Math.min(+m.end, +m.start + OFFER_GRACE_MS),
    )
    .sort((a, b) => a.start - b.start)[0];
  if (!due) return [];
  return [{ type: modeOf(due) === "auto" ? "record" : "ask", meeting: due }];
}

/** The next Zoom meeting that has not started yet, or null. */
export function nextMeeting(meetings, now) {
  return (
    meetings
      .filter((m) => m.zoomUrl && m.start > now)
      .sort((a, b) => a.start - b.start)[0] ?? null
  );
}
