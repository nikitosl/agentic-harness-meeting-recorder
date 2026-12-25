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
  upcoming.json          recorder → UI: calendar events of the next 24 hours
  meeting-rules.json     UI → recorder: the user's choice per meeting series
  refresh                UI: an empty file asking to read the calendar now
  recorder-state.json    recorder only: meetings already asked about or skipped
  prep/<key>/
    state.json           UI: project and the current preparation for a meeting
    brief-<generation>.json  agent: the brief that preparation wrote
  <id>/
    meeting.json         recorder: the calendar event and the recording state
    mic.m4a              recorder: the microphone (the user), AAC
    system.m4a           recorder: the call audio (everyone else), AAC
    transcript.json      recorder: the merged transcript
    live                 UI: an empty file while the user wants the live transcript
    live-transcript.json recorder: the live transcript so far, a draft
    live-chunks/         recorder only: audio chunks waiting for the speech server
    state.json           UI: projects, analysis conversation, triage decisions
    analysis.json        agent: summary, decisions, tasks, risks and facts
    state.json.lock/     UI: held while a window changes state.json
    facts.json           UI: the facts the user approved, the only part projects read
    stop                 UI: an empty file asking the recorder to stop
```

The folder is private: the recorder creates `~/.agentic-harness/meetings/`
with mode 0700 and tightens it if it is looser, so no other user of the Mac
can read anything in it, `settings.json` with the secret calendar address
included. The UI must not loosen it. Writers should still create
`settings.json` with mode 0600 (the recorder also tightens the file when it
reads it).

`<id>` is `YYYYMMDD-HHMM-<8 hex digits>`, local start time plus a hash of the
calendar occurrence, so it always matches `/^[\w-]+$/`.

## settings.json

```json
{ "mode": "ask", "calendarUrl": "https://calendar.google.com/calendar/ical/.../basic.ics" }
```

- `mode`: `ask` (notify and ask), `auto` (record without asking) or `off`.
  Missing or unknown means `ask`.
- `calendarUrl`: the calendar's secret iCal address. It is a credential:
  neither side prints it, logs it or shows it back, and the UI only shows
  whether it is set. See the folder permissions above.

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

An array, oldest first, of the timed, not cancelled calendar events starting
in the next 24 hours, with or without a meeting link:

```json
[{ "occurrenceId": "planning-uid/2026-12-16T11:00:00.000Z", "uid": "planning-uid",
   "uids": ["planning-uid"], "recurring": true, "title": "Planning", "start": "...", "end": "...",
   "zoomUrl": "https://zoom.us/j/1", "meetingUrl": "https://zoom.us/j/1",
   "description": "Agenda",
   "organizer": { "name": "Ivan", "email": "i@example.com" },
   "attendees": [{ "name": "Olga", "email": "o@example.com", "status": "accepted" }],
   "attendeeCount": 6, "rule": null, "plan": "ask" }]
```

`meetingUrl` is the event's Zoom link, else its Google Meet link, or `null`;
`zoomUrl` is the Zoom link only. `uid` is the calendar UID; it is the same for every meeting of a series, and
`recurring` says the meeting is one of a series. Google can keep one meeting
as several series with different UIDs; the plan lists it once, and `uids`
holds the UIDs of all its copies, `uid` first. `rule` is the user's choice
for the series from `meeting-rules.json`, or `null`. `plan` is what the
recorder will do at the start: `ask`, `record`, `skip` (not offered, or
already asked about) or `hidden` (the user removed it from the list).

## meeting-rules.json

Written by the UI, read by the recorder on every round:

```json
{ "planning-uid": { "mode": "auto", "title": "Planning" } }
```

Keys are calendar UIDs, so a choice covers every future meeting of a series.
`mode` is `ask` (ask at the start), `auto` (record without asking), `skip`
(neither ask nor record) or `hidden` (as `skip`, and listed apart in the UI;
`title` lets the UI list hidden meetings that are not coming up). A meeting
without an entry follows `mode` in `settings.json`. Entries with another mode
are ignored. The UI replaces the file whole, like `settings.json`, and saves a
choice for every UID in the meeting's `uids`, so it still holds when one copy
leaves the calendar; the recorder applies a choice saved for any of them. If
the file cannot be read, the recorder keeps the rules it last read; with none
read yet it asks instead of recording automatically.

## refresh

The UI creates this empty file to have the calendar read now instead of at
the next five-minute refresh. The recorder starts a round when it appears,
reads the calendar and deletes the file.

## <id>/meeting.json

```json
{
  "schema": 1,
  "id": "20261216-1100-1a2b3c4d",
  "occurrenceId": "sync-1@google.com",
  "title": "Синк по Agentic Harness",
  "start": "2026-12-16T08:00:00.000Z",
  "end": "2026-12-16T08:45:00.000Z",
  "zoomUrl": "https://us02web.zoom.us/j/1234567890?pwd=abc",
  "meetingUrl": "https://us02web.zoom.us/j/1234567890?pwd=abc",
  "location": "https://us02web.zoom.us/j/1234567890?pwd=abc",
  "description": "Повестка:\n1. Запись встреч",
  "organizer": { "name": "Nikita A", "email": "nikita@example.com" },
  "attendees": [{ "name": "Olga S", "email": "olga@example.com", "status": "needs-action" }],
  "recording": {
    "state": "recording",
    "startedAt": "2026-12-16T08:00:30.000Z",
    "stoppedAt": null,
    "error": null,
    "live": { "state": "listening", "error": null }
  }
}
```

`occurrenceId` names the calendar occurrence and does not change when the
meeting is moved: the event's `UID` for a single meeting, or
`UID/<original start, ISO 8601 UTC>` (the RECURRENCE-ID) for an occurrence of
a recurring series. Treat it as opaque. A recording started with "Record now"
has no calendar event: its `occurrenceId` is `manual-<start, ISO 8601 UTC>`,
its title is the start time ("Meeting 14:05"), and `end`, `zoomUrl` and
`meetingUrl` are `null`.

`recording.state` goes `recording` → `transcribing` → `done`, or ends in
`failed` with an `error`. `recording.live` is set while the live transcript is
on: `state` is `listening`, or `paused` with a human-readable `error` when the
speech server did not answer for the last chunk (the recording goes on). It
is `null` or missing while the live transcript is off and after the recording. Attendee `status` is the iCal PARTSTAT in lower case:
`accepted`, `declined`, `tentative` or `needs-action`.

## <id>/transcript.json

```json
[{ "start": 12.0, "end": 15.5, "speaker": "them", "text": "Начнём?" },
 { "start": 31.0, "end": 40.0, "speaker": "me", "text": "Хочу всё в харнесе." }]
```

Times are seconds from the start of the recording. `speaker` is `me` (the
microphone) or `them` (the call audio).

## <id>/live

The UI creates this empty file to turn the live transcript of the meeting
being recorded on, and deletes it to turn it off. It is off unless the user
turns it on, because it keeps the speech server busy during the meeting. The
recorder looks for the file every second while recording, and deletes it
when the recording stops.

## <id>/live-transcript.json

The live transcript: the format of `transcript.json`, rewritten whole after
each chunk while the live transcript is on. The recorder cuts each channel at
pauses into chunks of at most 15 seconds, so text appears a few seconds after
it is said. Only what was said while it was on is in it. It is a draft and
is kept after the recording; `transcript.json`, made from the whole
recording after it stops, is the transcript.

## <id>/state.json

Written by the UI only; the recorder never touches it. Every field is
optional; a missing or unreadable file, or one that is not a JSON object,
means `{}`.

```json
{
  "projectIds": ["357c5e56-50ec-499f-8d25-14f6eb316fcf"],
  "analysisConversationId": "4f1c...",
  "triage": {
    "facts": {
      "f1": { "status": "approved", "text": "Alerts go daily at 9" },
      "f2": { "status": "rejected" },
      "f3": { "projectId": "357c5e56-50ec-499f-8d25-14f6eb316fcf" }
    },
    "sentAt": "2026-12-25T10:00:00.000Z"
  }
}
```

- `projectIds` (array of strings): the ids of the projects the meeting
  belongs to, in `~/.agentic-harness/projects/projects.json`. An empty list
  means the user chose none; a missing field means none was chosen and the
  UI may guess one from the title. For a meeting whose analysis has `facts`
  the projects are those of its facts instead: of the facts not rejected
  while the user reviews them, of the approved ones once sent (the UI saves
  them here when it sends). Older versions wrote a single `projectId`, read
  as a list of one (an empty string as none).
- `triage` (object): the user's review of the analysis's `facts`. `facts`
  maps a fact's `id` to the decision: `status` is `approved` or `rejected`
  (missing while the fact waits), `text` the text as the user corrected it,
  `projectId` the project the user chose instead of the agent's (an empty
  string for none). `sentAt` (ISO time) is set once the approved facts were
  written to `facts.json`. A new analysis drops `triage`.
- `analysisStart` (object): a window is starting an analysis: `token` is
  that window's own, `at` (ISO time, stamped by the server's clock, which
  also judges its age) when it began; one stamped in the future counts as
  fresh. Only the window holding
  the token replaces it with `analysisConversationId` or clears it; one
  older than two minutes was left behind and may be taken over.

The UI changes `state.json` while holding the lock folder `state.json.lock`
next to it (`mkdir`; a lock older than a minute is stale and removed), from
the read to the write, so two windows cannot overwrite each other's
decisions. Starting an analysis and sending facts check the state they read
under that lock: a start goes ahead only if the meeting still has the
analysis conversation the window showed and no recent `analysisStart`;
sending reads the decisions there, sends nothing when `sentAt` is already
set, and refuses while an analysis is starting or another one replaced it.
- `analysisConversationId` (string): the agent conversation analysing it.
- `subtasks` (array): project subtasks earlier versions made from the
  meeting. `text` is the analysis task or transcript quote the subtask came
  from, `projectId` the project holding it, `subtaskId` its id. The UI shows
  them but no longer adds any.
- `project` and `backlog` were written by older versions (a working
  directory and backlog items in its `.agent/backlog.json`); the UI keeps
  them but no longer reads them.

## <id>/analysis.json

Written by the analysing agent; the recorder never touches it. Its presence
means the analysis is done. The UI starts the analysis on its own once a
meeting is `done` (see `analysisStart` in `state.json`), and from the
Analyze button.

```json
{
  "summary": "Agreed to record meetings locally.",
  "decisions": [{ "text": "Record locally", "at": 252 }],
  "tasks": [{ "text": "Import meetings", "owner": "Nikita", "due": "Friday", "at": 1335 }],
  "risks": [{ "text": "Consent outside Zoom" }],
  "facts": [{ "id": "f1", "text": "Meetings are recorded locally", "kind": "decision",
              "projectId": "357c5e56-50ec-499f-8d25-14f6eb316fcf", "at": 252 }]
}
```

- `summary` (string, required): three to five sentences.
- `decisions`, `tasks`, `risks` (arrays, required, may be empty) of points
  with `text` (string, required) and `at` (number, optional: seconds from the
  start of the recording). Tasks may also have `owner` and `due` (strings).
  Readers ignore points without `text` and fields of the wrong type.
- `facts` (array, optional): every statement worth keeping, for the user to
  approve, correct or reject one by one. `id` (string, unique in the list;
  readers number a missing or repeated one `f<position>`, or
  `f<position>-<n>` when that is taken too), `text` (string,
  required), `kind` (`fact`, `decision`, `task` or `risk`; anything else
  reads as `fact`), `projectId` (string: the project in `projects.json` the
  agent thinks it is about, empty for none) and `at` as above. An analysis
  without `facts`, written before they existed, needs no review: projects
  read it whole. One with `facts` reaches projects only through `facts.json`.

## Analysing again

The UI starts an analysis with one shell command that runs to the end on
the server, even if the window goes away, under the `state.json` lock: if
the state still has the analysis conversation the window showed and no
`analysisStart` younger than two minutes, it moves `analysis.json` and
`facts.json` aside to `analysis.prev.json` and `facts.prev.json` (when
analysing again), writes the start into `state.json` (dropping `triage` and
the old `analysisConversationId`), then deletes the `.prev.json` files. Any
failed step moves the files back and leaves `state.json` as it was; once the
new `state.json` is in place, signals are ignored, so the moved files stay
moved. So the
old facts can be neither reviewed again nor read until the new ones are
sent, and a failed start changes nothing. Readers ignore `*.prev.json`; one
left behind (its deletion failed) is overwritten by the next reset.

Once the analysis conversation exists, its start is never cleared: if its
id cannot be recorded, `analysisStart` stays until it expires, so no second
analysis begins meanwhile.

## <id>/facts.json

Written by the UI when the user sends the reviewed facts, under the
`state.json` lock and before it marks the meeting sent there; if that
fails, the UI deletes it again and reports when it cannot.
The recorder never touches it. The facts the user approved, as the user left them, in the order
of the analysis:

```json
[{ "id": "f1", "text": "Meetings are recorded locally, in the app", "kind": "decision",
   "projectId": "357c5e56-50ec-499f-8d25-14f6eb316fcf", "at": 252 }]
```

Agents of projects and of meeting preparation read `meeting.json` and this
file, and `analysis.json` only of a meeting without `facts.json` whose
analysis has no `facts`. A meeting whose facts are not sent yet reaches no
project.

## prep/<key>/

Preparing for a meeting before it starts. The recorder never reads or
writes `prep/`; the UI and the preparing agent share it. `<key>` is the first
16 hex digits of the SHA-256 of the meeting's `occurrenceId`, which may hold
`/` and `@` and so cannot name a folder. The same `occurrenceId` is in
`upcoming.json` before the meeting and in `<id>/meeting.json` once it is
recorded, so the UI shows the brief in both places.

`state.json`, written by the UI:

```json
{ "occurrenceId": "planning-uid/2026-12-16T11:00:00.000Z",
  "projectId": "357c5e56-50ec-499f-8d25-14f6eb316fcf",
  "generation": "0b6f4c1e-8d2a-4f5b-9c3e-7a1d2e3f4a5b", "conversationId": "4f1c..." }
```

- `projectId` (string): the id of the meeting's project in `projects.json`;
  an empty string means the user chose none. A recorded meeting without its
  own `projectId` in `state.json` takes this one.
- `generation` (string, a lower-case UUID): the current preparation. The UI
  makes a new one each time it starts preparing and drops it when the project
  changes; anything else is not read.
- `conversationId` (string): the agent conversation of that preparation.
  The UI saves it only while `generation` is still the one it started.

`brief-<generation>.json`, written by the agent of that preparation. Only the
file of the current `generation` counts, so a brief that an earlier
preparation writes late is ignored; the UI deletes older ones when it starts
a new preparation:

```json
{
  "context": "Where the project stands, as it bears on the meeting.",
  "updates": [{ "text": "Night mode merged" }],
  "questions": [{ "text": "Who checks consent in Meet?", "why": "Open since the last sync" }]
}
```

Readers ignore entries without `text` and fields of the wrong type. The
analysing agent of the recorded meeting reads it too and adds the questions
the meeting did not settle to `risks`.

## <id>/stop

The UI creates this empty file to stop the recording of that meeting. The
recorder stops, deletes the file and moves the meeting to `transcribing`.

## Deleting a meeting

The UI may delete a whole `<id>/` folder when the user deletes the meeting.
It does so only when `recording.state` is `done` or `failed`. The recorder
writes into a folder only while the meeting is `recording` or `transcribing`.
At start-up `recover()` reads every folder's `meeting.json` to find meetings
it must finish; it skips a folder whose `meeting.json` is missing or cannot
be read, so a folder deleted meanwhile does no harm. `recorder-state.json`
keeps the occurrence from being recorded a second time.
