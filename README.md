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
- After the call, transcribes both channels with a local OpenAI-compatible
  speech-to-text server such as whisper.cpp's `whisper-server`.

Audio and transcripts stay in `~/.agentic-harness/meetings/`. The files the
recorder and the UI share are described in [docs/contract.md](docs/contract.md).

## Development

```bash
npm install
npm test
```

Node 22 or newer. Tests use the built-in `node --test` runner.
