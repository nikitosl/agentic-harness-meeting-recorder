# Agentic Harness Meeting Recorder

Records Zoom meetings from your Google Calendar on macOS and transcribes them
on your machine, so that [Agentic Harness](https://github.com/nikitosl/agentic-harness)
can show them in its Meetings page, analyse them with an agent and turn them
into backlog items.

This repository is a component of Agentic Harness. It runs inside the Agentic
Harness macOS app from [agentic-harness-ui](https://github.com/nikitosl/agentic-harness-ui),
which loads it from a sibling checkout.

## What it does

- Reads your calendar from its secret iCal address and finds meetings with a
  Zoom link, with their title, attendees and description.
- When such a meeting starts, asks whether to record it, or records it at once.
- Records the microphone and the call audio as two channels, so the transcript
  knows what you said and what others said.
- While recording, if you turn on Live transcript on the Meetings page, cuts
  each channel at pauses into short chunks and transcribes them as they come,
  so the text shows up in the meeting a few seconds after it is said. It is
  off by default: it keeps the speech server busy for the whole meeting.
- After the call, transcribes both channels with a local OpenAI-compatible
  speech-to-text server such as whisper.cpp's `whisper-server`.

Audio and transcripts stay in `~/.agentic-harness/meetings/`. The files the
recorder and the UI share are described in [docs/contract.md](docs/contract.md).

## Recording helper

Audio is recorded by a small native helper, `native/meeting-recorder-helper.swift`
(macOS 14.4 or newer): the call audio through a Core Audio process tap and the
microphone through AVAudioEngine, each into its own AAC file (`system.m4a`,
`mic.m4a`, about 30 MB per hour). Build it with `npm run build:helper`; the
Swift compiler comes with the Xcode Command Line Tools.

macOS asks the app that starts the helper — the Agentic Harness macOS app —
for the microphone and for "System Audio Recording Only" the first time.
Without them the files contain silence.

## Development

```bash
npm install
npm test
```

Node 22 or newer. Tests use the built-in `node --test` runner.
