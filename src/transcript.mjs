/**
 * Turning the two recorded channels into one transcript. The microphone is
 * the user, the call audio everyone else, so speakers come for free. Without
 * headphones the microphone also hears the call from the speakers; such
 * echoes are dropped when they repeat call audio heard at the same time.
 */

/** Phrases Whisper is known to produce on silence or music. */
const HALLUCINATIONS = [
  /^\[[^\]]*\]$/,
  /^\([^)]*\)$/,
  /^продолжение следует/i,
  /^субтитры (сделал|создавал|подготовил)/i,
  /^редактор субтитров/i,
  /^спасибо за просмотр/i,
  /^thanks? (you )?for watching/i,
];

const tokens = (text) =>
  new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/** Shorter microphone segments are always kept: "да" over someone else is a reply. */
const MIN_ECHO_TOKENS = 3;

/** Share of the microphone segment's words heard in the call audio. */
function heardShare(micText, callText) {
  const mic = tokens(micText);
  const call = tokens(callText);
  let shared = 0;
  for (const t of mic) if (call.has(t)) shared += 1;
  return mic.size ? shared / mic.size : 0;
}

const sharedTime = (a, b) =>
  Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));

/**
 * The microphone repeats call audio played through the speakers. Whisper cuts
 * the two channels differently, so the segment is compared with all call
 * segments it overlaps.
 */
function isEcho(mic, call) {
  if (tokens(mic.text).size < MIN_ECHO_TOKENS) return false;
  const around = call.filter((t) => sharedTime(mic, t) > 0);
  const covered = around.reduce((sum, t) => sum + sharedTime(mic, t), 0);
  const duration = Math.max(mic.end - mic.start, 0.1);
  return (
    covered / duration >= 0.5 &&
    heardShare(mic.text, around.map((t) => t.text).join(" ")) >= 0.6
  );
}

/** Sounds that say nothing on their own; Whisper also hears them in silence. */
const SOUND = /^(м+(-м+)*|мхм|хм+|угу|уху|ага|аа+|э+)$/i;

const words = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+(-[\p{L}\p{N}]+)*/gu) ?? [];

const isSpeech = (segment) => {
  const text = segment.text;
  return (
    text !== "" &&
    !HALLUCINATIONS.some((re) => re.test(text)) &&
    !words(text).every((w) => SOUND.test(w))
  );
};

/** "да да да да" becomes "да": Whisper loops on one word. */
const collapseRepeats = (text) =>
  text.replace(/(?<![\p{L}\p{N}])([\p{L}\p{N}]+)(?:[\s,.!?…;:—–-]+\1(?![\p{L}\p{N}])){2,}/giu, "$1");

/** A phrase repeated segment after segment is Whisper looping, not the speaker. */
const repeatsPrevious = (segment, i, all) =>
  i > 0 && words(segment.text).join(" ") === words(all[i - 1].text).join(" ");

const clean = (segments) =>
  segments
    .map((s) => ({ ...s, text: collapseRepeats(String(s.text ?? "").trim()) }))
    .filter(isSpeech)
    .filter((s, i, all) => !repeatsPrevious(s, i, all));

/** One time-ordered transcript of the microphone (me) and call audio (them). */
export function mergeChannels(mic, call) {
  const them = clean(call).map((s) => ({ ...s, speaker: "them" }));
  const me = clean(mic)
    .filter((s) => !isEcho(s, them))
    .map((s) => ({ ...s, speaker: "me" }));
  return [...them, ...me]
    .sort((a, b) => a.start - b.start)
    .map(({ start, end, speaker, text }) => ({ start, end, speaker, text }));
}

/**
 * Timed segments of an audio file from an OpenAI-compatible speech-to-text
 * server, such as whisper.cpp's whisper-server.
 */
export async function transcribeFile(
  baseUrl,
  audio,
  filename,
  { fetch = globalThis.fetch, signal } = {},
) {
  const form = new FormData();
  form.append("file", audio, filename);
  form.append("model", "whisper-1");
  form.append("response_format", "verbose_json");
  const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/audio/transcriptions`, {
    method: "POST",
    body: form,
    signal,
  });
  if (!response.ok) {
    throw new Error(`Speech server answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  const { segments } = await response.json();
  const timed =
    Array.isArray(segments) &&
    segments.every((s) => Number.isFinite(s?.start) && Number.isFinite(s?.end));
  if (!timed) {
    throw new Error(
      "The speech server returned no timed segments; it must answer response_format=verbose_json with segments.",
    );
  }
  return segments.map((s) => ({ start: s.start, end: s.end, text: String(s.text ?? "").trim() }));
}
