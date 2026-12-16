# Data contract

The recorder and the Agentic Harness UI share nothing but files under
`~/.agentic-harness/meetings/`. The recorder runs inside the Agentic Harness
macOS app; the UI reads and writes these files through the Agent Server. Every
JSON file is written atomically (a temporary file in the same folder, then a
rename), so a reader never sees half a file.

## Layout

```text
~/.agentic-harness/meetings/
  settings.json          UI → recorder: mode and calendar address
  status.json            recorder → UI: calendar and recording status
  upcoming.json          recorder → UI: Zoom meetings of the next 24 hours
  recorder-state.json    recorder only: meetings already asked about or skipped
  <id>/
    meeting.json         recorder: the calendar event and the recording state
    mic.webm             recorder: the microphone (the user)
    system.webm          recorder: the call audio (everyone else)
    transcript.json      recorder: the merged transcript
    state.json           UI: project, analysis conversation, backlog items
    analysis.json        agent: decisions, tasks and risks
    stop                 UI: an empty file asking the recorder to stop
```

`<id>` is `YYYYMMDD-HHMM-<8 hex digits>`, local start time plus a hash of the
calendar occurrence, so it always matches `/^[\w-]+$/`.

## settings.json

```json
{ "mode": "ask", "calendarUrl": "https://calendar.google.com/calendar/ical/.../basic.ics" }
```

- `mode`: `ask` (notify and ask), `auto` (record without asking) or `off`.
  Missing or unknown means `ask`.
- `calendarUrl`: the calendar's secret iCal address. It is a credential: the
  recorder keeps the file readable by the user only (mode 0600), and neither
  side prints it, logs it or shows it back. The UI only shows whether it is set.

## status.json

```json
{
  "updatedAt": "2026-12-16T08:12:00.000Z",
  "calendar": { "state": "ok", "checkedAt": "2026-12-16T08:10:00.000Z", "error": null },
  "recording": { "meetingId": "20261216-1100-1a2b3c4d", "startedAt": "2026-12-16T08:00:30.000Z" }
}
```

`calendar.state` is `ok`, `missing` (no address set) or `error` (with a
human-readable `error`). `recording` is `null` when nothing is being recorded.

## upcoming.json

An array, oldest first, of Zoom meetings starting in the next 24 hours:

```json
[{ "occurrenceId": "uid/2026-12-16T11:00:00.000Z", "title": "Planning",
   "start": "...", "end": "...", "zoomUrl": "https://zoom.us/j/1",
   "attendeeCount": 6, "plan": "ask" }]
```

`plan` is what the recorder will do at the start: `ask`, `record` or `skip`
(offers are off, or the user skipped this meeting).

## <id>/meeting.json

```json
{
  "schema": 1,
  "id": "20261216-1100-1a2b3c4d",
  "occurrenceId": "sync-1@google.com/2026-12-16T08:00:00.000Z",
  "title": "Синк по Agentic Harness",
  "start": "2026-12-16T08:00:00.000Z",
  "end": "2026-12-16T08:45:00.000Z",
  "zoomUrl": "https://us02web.zoom.us/j/1234567890?pwd=abc",
  "location": "https://us02web.zoom.us/j/1234567890?pwd=abc",
  "description": "Повестка:\n1. Запись встреч",
  "organizer": { "name": "Nikita A", "email": "nikita@example.com" },
  "attendees": [{ "name": "Olga S", "email": "olga@example.com", "status": "needs-action" }],
  "recording": {
    "state": "recording",
    "startedAt": "2026-12-16T08:00:30.000Z",
    "stoppedAt": null,
    "error": null
  }
}
```

`recording.state` goes `recording` → `transcribing` → `done`, or ends in
`failed` with an `error`. Attendee `status` is the iCal PARTSTAT in lower case:
`accepted`, `declined`, `tentative` or `needs-action`.

## <id>/transcript.json

```json
[{ "start": 12.0, "end": 15.5, "speaker": "them", "text": "Начнём?" },
 { "start": 31.0, "end": 40.0, "speaker": "me", "text": "Хочу всё в харнесе." }]
```

Times are seconds from the start of the recording. `speaker` is `me` (the
microphone) or `them` (the call audio).

## <id>/state.json and <id>/analysis.json

Owned by the UI and by the analysing agent; the recorder never touches them.
`state.json` holds `project`, `analysisConversationId` and `backlog`;
`analysis.json` holds `summary`, `decisions`, `tasks` and `risks`, each point
with `text` and an optional `at` in seconds.

## <id>/stop

The UI creates this empty file to stop the recording of that meeting. The
recorder stops, deletes the file and moves the meeting to `transcribing`.
