/**
 * After a recording stops: send each recorded channel to the speech server,
 * merge them into <id>/transcript.json and move the meeting to `done`, or to
 * `failed` with the reason. The audio files are always kept.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { assertMeetingId, updateRecording, writeJsonAtomic } from "./store.mjs";
import { mergeChannels, transcribeFile } from "./transcript.mjs";

/** whisper.cpp's whisper-server as the Agentic Harness setup runs it. */
export const DEFAULT_WHISPER_URL = "http://127.0.0.1:8178/v1";

const CHANNELS = { mic: "mic.webm", call: "system.webm" };

/**
 * How long a channel may take on the speech server. whisper-server needs a
 * few minutes for an hour of speech; this only stops a server that hangs.
 */
export const DEFAULT_TIMEOUT_MS = 60 * 60_000;

export async function transcribeMeeting(
  root,
  id,
  {
    whisperUrl = DEFAULT_WHISPER_URL,
    fetch = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {},
) {
  // Checked before any file is read or written: the id names a folder, and
  // a folder without meeting.json is not a meeting.
  assertMeetingId(id);
  const dir = join(root, id);
  if (!existsSync(join(dir, "meeting.json"))) throw new Error(`No meeting ${id}`);
  const recorded = (name) => existsSync(join(dir, name)) && statSync(join(dir, name)).size > 0;
  const segments = async (name) =>
    recorded(name)
      ? transcribeFile(whisperUrl, new Blob([readFileSync(join(dir, name))]), name, {
          fetch,
          signal: AbortSignal.timeout(timeoutMs),
        })
      : [];

  try {
    if (!recorded(CHANNELS.mic) && !recorded(CHANNELS.call)) {
      throw new Error("No audio was recorded.");
    }
    const [mic, call] = await Promise.all([segments(CHANNELS.mic), segments(CHANNELS.call)]);
    writeJsonAtomic(join(dir, "transcript.json"), mergeChannels(mic, call));
    updateRecording(root, id, { state: "done", error: null });
  } catch (error) {
    const message =
      error?.name === "TimeoutError"
        ? `The speech server did not answer within ${Math.round(timeoutMs / 60_000)} min.`
        : error.message;
    updateRecording(root, id, { state: "failed", error: message });
  }
}
