/**
 * Meetings from a Google Calendar iCal feed (the calendar's "secret address
 * in iCal format"). Recurring series are expanded with their moved and
 * excluded occurrences, times are converted from the event's time zone, and
 * cancelled and all-day events are left out.
 */
import ICAL from "ical.js";

const ZOOM_LINK =
  /https:\/\/(?:[\w-]+\.)*zoom\.us\/(?:j|my|s|w)\/[\w./?=&%-]*[\w/=&%-]/i;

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

function toMeeting(event, start, end) {
  const vevent = event.component;
  const organizer = vevent.getFirstProperty("organizer");
  const description = plainText(event.description);
  return {
    uid: event.uid,
    occurrenceId: `${event.uid}/${start.toISOString()}`,
    title: event.summary ?? "",
    start,
    end,
    location: event.location ?? "",
    description,
    zoomUrl: zoomLink(event.location, description),
    organizer: organizer ? person(organizer) : null,
    attendees: attendees(vevent),
  };
}

const isCancelled = (event) =>
  String(event.component.getFirstPropertyValue("status") ?? "").toUpperCase() ===
  "CANCELLED";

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

/** Timed, not cancelled meetings that start in [from, to), oldest first. */
export function meetingsBetween(icsText, from, to) {
  const root = parse(icsText);
  const masters = new Map();
  const exceptions = [];
  for (const vevent of root.getAllSubcomponents("vevent")) {
    const event = new ICAL.Event(vevent);
    if (event.isRecurrenceException()) exceptions.push(event);
    else masters.set(event.uid, event);
  }
  for (const exception of exceptions) {
    const master = masters.get(exception.uid);
    if (master) master.relateException(exception);
    else masters.set(`${exception.uid}#${exception.recurrenceId}`, exception);
  }

  const meetings = [];
  const keep = (event, startTime, endTime) => {
    if (startTime.isDate || isCancelled(event)) return;
    const start = startTime.toJSDate();
    if (start >= from && start < to) {
      meetings.push(toMeeting(event, start, endTime.toJSDate()));
    }
  };

  for (const event of masters.values()) {
    if (!event.isRecurring()) {
      keep(event, event.startDate, event.endDate);
      continue;
    }
    const iterator = event.iterator();
    for (let next = iterator.next(); next; next = iterator.next()) {
      if (next.toJSDate() >= to) break;
      const details = event.getOccurrenceDetails(next);
      keep(details.item, details.startDate, details.endDate);
    }
  }
  return meetings.sort((a, b) => a.start - b.start);
}
