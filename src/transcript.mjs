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

function similarity(a, b) {
  const x = tokens(a);
  const y = tokens(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const t of x) if (y.has(t)) shared += 1;
  return shared / Math.min(x.size, y.size);
}

function overlap(a, b) {
  const shared = Math.min(a.end, b.end) - Math.max(a.start, b.start);
  return shared > 0 ? shared / Math.max(a.end - a.start, 0.1) : 0;
}

const isSpeech = (segment) => {
  const text = segment.text.trim();
  return text !== "" && !HALLUCINATIONS.some((re) => re.test(text));
};

const clean = (segments) =>
  segments
    .map((s) => ({ ...s, text: String(s.text ?? "").trim() }))
    .filter(isSpeech);

/** One time-ordered transcript of the microphone (me) and call audio (them). */
export function mergeChannels(mic, call) {
  const them = clean(call).map((s) => ({ ...s, speaker: "them" }));
  const me = clean(mic)
    .filter((s) => !them.some((t) => overlap(s, t) >= 0.5 && similarity(s.text, t.text) >= 0.6))
    .map((s) => ({ ...s, speaker: "me" }));
  return [...them, ...me]
    .sort((a, b) => a.start - b.start)
    .map(({ start, end, speaker, text }) => ({ start, end, speaker, text }));
}

/**
 * Timed segments of an audio file from an OpenAI-compatible speech-to-text
 * server, such as whisper.cpp's whisper-server.
 */
export async function transcribeFile(baseUrl, audio, filename, { fetch = globalThis.fetch } = {}) {
  const form = new FormData();
  form.append("file", audio, filename);
  form.append("model", "whisper-1");
  form.append("response_format", "verbose_json");
  const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/audio/transcriptions`, {
    method: "POST",
    body: form,
  });
  if (!response.ok) {
    throw new Error(`Speech server answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  const { segments = [] } = await response.json();
  return segments.map((s) => ({ start: s.start, end: s.end, text: String(s.text ?? "").trim() }));
}
