/**
 * Meetings from a Google Calendar iCal feed (the calendar's "secret address
 * in iCal format"). Recurring series are expanded with their moved and
 * excluded occurrences, times are converted from the event's time zone, and
 * cancelled and all-day events are left out.
 */
import ICAL from "ical.js";

const ZOOM_LINK =
  /https:\/\/(?:[\w-]+\.)*zoom\.us\/(?:j|my|s|w)\/[\w./?=&%-]*[\w/=&%-]/i;

const MEET_LINK = /https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}/i;

/** The first Zoom link in the given texts, else the first Google Meet link, or null. */
export function meetingLink(...texts) {
  const zoom = zoomLink(...texts);
  if (zoom) return zoom;
  for (const text of texts) {
    const match = typeof text === "string" ? MEET_LINK.exec(text) : null;
    if (match) return match[0];
  }
  return null;
}

/** The first Zoom meeting link in the given texts, or null. */
export function zoomLink(...texts) {
  for (const text of texts) {
    const match = typeof text === "string" ? ZOOM_LINK.exec(text) : null;
    if (match) return match[0];
  }
  return null;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };

/** Google writes descriptions as HTML; keep the text and its line breaks. */
function plainText(value) {
  return String(value ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name) => ENTITIES[name])
    .trim();
}

function person(property) {
  const email = String(property.getFirstValue() ?? "").replace(/^mailto:/i, "");
  return { name: property.getParameter("cn") ?? "", email };
}

function attendees(vevent) {
  return vevent
    .getAllProperties("attendee")
    .filter((p) => (p.getParameter("cutype") ?? "INDIVIDUAL") === "INDIVIDUAL")
    .map((p) => ({
      ...person(p),
      status: String(p.getParameter("partstat") ?? "needs-action").toLowerCase(),
    }));
}

/** Offset of `timeZone` from UTC at `instant`, in milliseconds. */
function zoneOffset(instant, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(instant)
      .map((p) => [p.type, Number(p.value)]),
  );
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return wall - instant;
}

/**
 * The instant of an iCal time. ical.js reads a TZID the feed does not
 * describe as local time; such times are converted with the system's time
 * zone database instead. Occurrences of a series lose the TZID name, so the
 * series passes its own as `timeZone`. Throws for a zone name it does not know.
 */
function toDate(time, timeZone = time.timezone) {
  if (time.zone?.tzid !== "floating" || !timeZone) return time.toJSDate();
  const wall = Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second);
  try {
    // Twice, so a guess on the other side of a DST change is corrected.
    const first = wall - zoneOffset(wall, timeZone);
    return new Date(wall - zoneOffset(first, timeZone));
  } catch {
    throw new Error(`unknown time zone "${timeZone}"`);
  }
}

function toMeeting(event, occurrenceId, start, end) {
  const vevent = event.component;
  const organizer = vevent.getFirstProperty("organizer");
  const description = plainText(event.description);
  return {
    uid: event.uid,
    occurrenceId,
    title: event.summary ?? "",
    start,
    end,
    location: event.location ?? "",
    description,
    zoomUrl: zoomLink(event.location, description),
    // Zoom or Google Meet; Google also puts the Meet link in its own property.
    meetingUrl: meetingLink(
      event.location,
      description,
      vevent.getFirstPropertyValue("x-google-conference"),
    ),
    organizer: organizer ? person(organizer) : null,
    attendees: attendees(vevent),
  };
}

const isCancelled = (event) =>
  String(event.component.getFirstPropertyValue("status") ?? "").toUpperCase() ===
  "CANCELLED";

const DAY_MS = 86_400_000;
const yyyymmdd = (date) => date.toISOString().slice(0, 10).replaceAll("-", "");

/** The date (YYYYMMDD) of a date-time property in an unfolded event, or "". */
function dayOf(event, name) {
  return event.match(new RegExp(String.raw`^${name}(?:;[^:\r\n]*)?:(\d{8})`, "im"))?.[1] ?? "";
}

/** Days between repeats at most, per FREQ, for rules without BY* parts. */
const MAX_GAP_DAYS = { SECONDLY: 1, MINUTELY: 1, HOURLY: 1, DAILY: 2, WEEKLY: 14, MONTHLY: 62, YEARLY: 4 * 366 };

/** Whether a series certainly ended before `first` (YYYYMMDD). */
function endedBefore(event, first) {
  const rule = event.match(/^RRULE[;:]([^\r\n]*)/im)?.[1].toUpperCase() ?? "";
  if (/^RDATE[;:]/im.test(event)) return false;
  const until = rule.match(/UNTIL=(\d{8})/)?.[1];
  if (until) return until < first;
  const count = Number(rule.match(/COUNT=(\d+)/)?.[1]);
  const freq = rule.match(/FREQ=([A-Z]+)/)?.[1];
  // BY* rules can spread repeats far apart (BYMONTH=1 repeats yearly); only
  // plain rules, and weekly ones on plain weekdays, are bounded.
  const by = [...rule.matchAll(/(BY[A-Z]+)=([^;]*)/g)];
  const plain = by.every(([, name, value]) => freq === "WEEKLY" && name === "BYDAY" && /^(?:MO|TU|WE|TH|FR|SA|SU)(?:,(?:MO|TU|WE|TH|FR|SA|SU))*$/.test(value));
  const gap = plain ? MAX_GAP_DAYS[freq] : undefined;
  const start = dayOf(event, "DTSTART");
  if (!count || !gap || !start) return false;
  const interval = Number(rule.match(/INTERVAL=(\d+)/)?.[1]) || 1;
  const from = Date.UTC(+start.slice(0, 4), +start.slice(4, 6) - 1, +start.slice(6, 8));
  return yyyymmdd(new Date(from + count * interval * gap * DAY_MS)) < first;
}

const BEGIN_EVENT = /^BEGIN:VEVENT[ \t]*\r?$/gim;
const END_EVENT = /^END:VEVENT[ \t]*\r?$/gim;

/**
 * The feed without events that cannot start in [from, to): one-off events
 * and moved occurrences dated far from it, and series that certainly ended
 * before it. A Google calendar with years of history is tens of megabytes,
 * which ical.js cannot parse whole; what is left is small. Dates are
 * compared as written, with two days to spare for time zones; property
 * names in any case. One pass over the text: a feed cut off inside an event
 * keeps its tail for ical.js to reject.
 */
export function withoutDistantEvents(icsText, from, to) {
  const first = yyyymmdd(new Date(+from - 2 * DAY_MS));
  const last = yyyymmdd(new Date(+to + 2 * DAY_MS));
  const near = (day) => day !== "" && day >= first && day <= last;
  const keep = (block) => {
    const event = block.replace(/\r?\n[ \t]/g, "");
    if (/^(?:RRULE|RDATE)[;:]/im.test(event)) return !endedBefore(event, first);
    // A moved occurrence matters where it moved to and where it was.
    return near(dayOf(event, "DTSTART")) || near(dayOf(event, "RECURRENCE-ID"));
  };
  const parts = [];
  let position = 0;
  for (;;) {
    BEGIN_EVENT.lastIndex = position;
    const begin = BEGIN_EVENT.exec(icsText);
    if (!begin) break;
    END_EVENT.lastIndex = begin.index;
    const end = END_EVENT.exec(icsText);
    if (!end) break;
    let stop = end.index + end[0].length;
    if (icsText[stop] === "\n") stop += 1;
    parts.push(icsText.slice(position, begin.index));
    const block = icsText.slice(begin.index, stop);
    if (keep(block)) parts.push(block);
    position = stop;
  }
  parts.push(icsText.slice(position));
  return parts.join("");
}

function parse(icsText) {
  let root;
  try {
    root = new ICAL.Component(ICAL.parse(icsText));
  } catch {
    throw new Error("The calendar address did not return an iCalendar feed.");
  }
  if (root.name !== "vcalendar") {
    throw new Error("The calendar address did not return an iCalendar feed.");
  }
  for (const zone of root.getAllSubcomponents("vtimezone")) {
    ICAL.TimezoneService.register(zone);
  }
  return root;
}

/**
 * Timed, not cancelled meetings that start in [from, to), oldest first.
 * An occurrence of a series keeps the id of its original date (RECURRENCE-ID)
 * when it is moved, and a single meeting is identified by its UID, so a
 * moved meeting is still the same meeting. Events that cannot be read, such
 * as ones in an unknown time zone, are skipped and reported to `onWarning`.
 */
export function meetingsBetween(icsText, from, to, { onWarning = () => {} } = {}) {
  const root = parse(withoutDistantEvents(icsText, from, to));
  const masters = new Map();
  const orphans = [];
  const exceptions = [];
  for (const vevent of root.getAllSubcomponents("vevent")) {
    const event = new ICAL.Event(vevent);
    if (event.isRecurrenceException()) exceptions.push(event);
    else masters.set(event.uid, event);
  }
  for (const exception of exceptions) {
    const master = masters.get(exception.uid);
    if (master) master.relateException(exception);
    else orphans.push(exception);
  }

  const meetings = [];
  const keep = (event, occurrenceId, startTime, endTime, timeZone) => {
    if (startTime.isDate || isCancelled(event)) return;
    try {
      const start = toDate(startTime, timeZone ?? startTime.timezone);
      if (start >= from && start < to) {
        const end = toDate(endTime, timeZone ?? endTime.timezone);
        meetings.push(toMeeting(event, occurrenceId, start, end));
      }
    } catch (error) {
      onWarning(`Skipped "${event.summary ?? event.uid}": ${error.message}`);
    }
  };
  const seriesId = (event, recurrenceTime) => {
    try {
      const zone = recurrenceTime.timezone ?? event.startDate.timezone;
      return `${event.uid}/${toDate(recurrenceTime, zone).toISOString()}`;
    } catch {
      return `${event.uid}/${recurrenceTime.toString()}`;
    }
  };

  for (const event of masters.values()) {
    if (!event.isRecurring()) {
      keep(event, event.uid, event.startDate, event.endDate);
      continue;
    }
    // Moved occurrences are checked on their own: a move can bring one into
    // the window from a date outside it, or take one out.
    for (const exception of Object.values(event.exceptions)) {
      keep(exception, seriesId(event, exception.recurrenceId), exception.startDate, exception.endDate);
    }
    const seriesZone = event.startDate.timezone;
    const iterator = event.iterator();
    for (let next = iterator.next(); next; next = iterator.next()) {
      let at;
      try {
        at = toDate(next, seriesZone);
      } catch (error) {
        onWarning(`Skipped "${event.summary ?? event.uid}": ${error.message}`);
        break;
      }
      if (at >= to) break;
      const details = event.getOccurrenceDetails(next);
      if (details.item !== event) continue;
      keep(event, seriesId(event, next), details.startDate, details.endDate, seriesZone);
    }
  }
  for (const orphan of orphans) {
    keep(orphan, seriesId(orphan, orphan.recurrenceId), orphan.startDate, orphan.endDate);
  }
  // Google keeps copies of a meeting as separate series (each with its own
  // UID) after it is moved or split; one meeting is listed once, as the copy
  // with the smallest id, so the choice does not depend on the feed's order.
  // `uids` lists the UIDs of all its copies, the kept one first. Copies share
  // the call link; events without one are never taken for copies.
  const kept = new Map();
  return meetings
    .sort((a, b) => a.start - b.start || (a.occurrenceId < b.occurrenceId ? -1 : 1))
    .filter((m) => {
      const key = `${+m.start}\n${m.title}\n${m.meetingUrl ?? `no link: ${m.uid}`}`;
      const first = kept.get(key);
      if (first) {
        if (!first.uids.includes(m.uid)) first.uids.push(m.uid);
        return false;
      }
      m.uids = [m.uid];
      kept.set(key, m);
      return true;
    });
}
