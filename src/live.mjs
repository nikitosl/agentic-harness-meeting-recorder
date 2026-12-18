/**
 * The live transcript of a recording: while the user has it turned on, the
 * helper cuts each channel into short chunks at pauses, and each chunk is
 * sent to the speech server as it comes. The text so far is kept in
 * <id>/live-transcript.json in the format of transcript.json, so echoes are
 * dropped the same way, also when the call chunk arrives after the
 * microphone's. It is a draft: after Stop the whole recording is transcribed
 * again into transcript.json.
 */
import { readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { updateRecording, writeJsonAtomic } from "./store.mjs";
import { mergeChannels, transcribeFile } from "./transcript.mjs";
import { DEFAULT_WHISPER_URL } from "./transcribe-meeting.mjs";

/** A chunk is at most 15 s of speech; the server takes about 1 s for it. */
const CHUNK_TIMEOUT_MS = 60_000;

export function createLiveTranscript({
  root,
  id,
  whisperUrl = DEFAULT_WHISPER_URL,
  fetch = globalThis.fetch,
}) {
  const path = join(root, id, "live-transcript.json");
  const heard = { mic: [], system: [] };
  const queue = [];
  let running = null;
  let stopped = false;
  let chunkDir = null;

  const setLive = (live) => updateRecording(root, id, { live });

  async function transcribe({ channel, file, start }) {
    try {
      const segments = await transcribeFile(whisperUrl, new Blob([readFileSync(file)]), basename(file), {
        fetch,
        signal: AbortSignal.timeout(CHUNK_TIMEOUT_MS),
      });
      heard[channel].push(
        ...segments.map((s) => ({ ...s, start: s.start + start, end: s.end + start })),
      );
      writeJsonAtomic(path, mergeChannels(heard.mic, heard.system));
      if (!stopped) setLive({ state: "listening", error: null });
    } catch (error) {
      if (!stopped) setLive({ state: "paused", error: error.message });
    } finally {
      // Live text must keep up with the meeting: a chunk is not retried.
      rmSync(file, { force: true });
    }
  }

  /** One chunk at a time, in the order they came. */
  async function drain() {
    while (queue.length) await transcribe(queue.shift());
    running = null;
  }

  return {
    /** A chunk the helper wrote: {channel: "mic" | "system", file, start, end}. */
    add(chunk) {
      if (stopped) return;
      chunkDir ??= dirname(chunk.file);
      queue.push(chunk);
      running ??= drain();
    },

    /** The user turned live on or off; `live` in meeting.json says which. */
    setEnabled(on) {
      if (!stopped) setLive(on ? { state: "listening", error: null } : null);
    },

    /** Resolves when the chunks added so far are done. */
    async idle() {
      await running;
    },

    /** The recording stopped: finish the chunk in flight and drop the rest. */
    async stop() {
      stopped = true;
      for (const { file } of queue.splice(0)) rmSync(file, { force: true });
      await running;
      if (chunkDir) rmSync(chunkDir, { recursive: true, force: true });
      setLive(null);
    },
  };
}
