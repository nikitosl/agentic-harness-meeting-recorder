import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeChannels, transcribeFile } from "../src/transcript.mjs";

const seg = (start, end, text) => ({ start, end, text });

test("labels microphone segments as me and call audio as them, in time order", () => {
  const merged = mergeChannels(
    [seg(5, 8, " Хочу всё в харнесе.")],
    [seg(0, 4, "Начнём?"), seg(9, 12, "Тогда нужен раздел.")],
  );
  assert.deepEqual(merged, [
    { start: 0, end: 4, speaker: "them", text: "Начнём?" },
    { start: 5, end: 8, speaker: "me", text: "Хочу всё в харнесе." },
    { start: 9, end: 12, speaker: "them", text: "Тогда нужен раздел." },
  ]);
});

test("drops a microphone segment that echoes the call audio from the speakers", () => {
  const merged = mergeChannels(
    [seg(10.2, 13, "тогда нужен отдельный раздел встречи"), seg(20, 22, "Согласен")],
    [seg(10, 13, "Тогда нужен отдельный раздел «Встречи».")],
  );
  assert.deepEqual(
    merged.map((s) => [s.speaker, s.text]),
    [
      ["them", "Тогда нужен отдельный раздел «Встречи»."],
      ["me", "Согласен"],
    ],
  );
});

test("keeps the user's own words said over someone else", () => {
  const merged = mergeChannels(
    [seg(10, 12, "Подожди, а сроки какие?")],
    [seg(10, 13, "Тогда нужен отдельный раздел")],
  );
  assert.equal(merged.length, 2);
});

test("keeps a short reply said over someone else, even if its word is in their phrase", () => {
  const merged = mergeChannels(
    [seg(10, 11, "Да")],
    [seg(9, 12, "Да, давайте откроем следующий раздел")],
  );
  assert.deepEqual(merged.map((s) => s.speaker), ["them", "me"]);
});

test("drops an echo even when the call audio is split into different segments", () => {
  const merged = mergeChannels(
    [seg(10, 12, "нам нужен отдельный раздел встречи")],
    [seg(9, 11, "Нам нужен отдельный"), seg(11, 13, "раздел встречи.")],
  );
  assert.deepEqual(merged.map((s) => s.speaker), ["them", "them"]);
});

test("drops empty segments and Whisper's phrases made up on silence", () => {
  const merged = mergeChannels(
    [seg(0, 1, " "), seg(1, 2, "[BLANK_AUDIO]"), seg(2, 3, "Продолжение следует...")],
    [seg(3, 4, "Субтитры сделал DimaTorzok"), seg(4, 5, "(музыка)"), seg(5, 6, "Привет")],
  );
  assert.deepEqual(merged.map((s) => s.text), ["Привет"]);
});

test("drops segments made only of sounds like «угу» or «м-м»", () => {
  const merged = mergeChannels(
    [seg(0, 13, "уху"), seg(13, 15, "М-м-м, м-м."), seg(15, 16, "Угу."), seg(16, 17, "мхм мхм"), seg(17, 18, "Да")],
    [seg(20, 21, "Ага."), seg(21, 23, "Ага, понял")],
  );
  assert.deepEqual(merged.map((s) => s.text), ["Да", "Ага, понял"]);
});

test("keeps short questions like «И?» and «А?»", () => {
  const merged = mergeChannels([seg(0, 1, "И?"), seg(2, 3, "А?"), seg(4, 5, "Ааа.")], []);
  assert.deepEqual(merged.map((s) => s.text), ["И?", "А?"]);
});

test("collapses repeats joined by hyphens and dashes", () => {
  const merged = mergeChannels([seg(0, 1, "да-да-да, понял"), seg(2, 3, "так — так — так; всё")], []);
  assert.deepEqual(merged.map((s) => s.text), ["да, понял", "так; всё"]);
});

test("collapses a word Whisper repeats three or more times in a row", () => {
  const merged = mergeChannels(
    [seg(0, 5, "да да да да да да и там"), seg(6, 8, "Нет-нет, всё. Всё. Всё. Готово")],
    [seg(10, 12, "Да, да, хорошо")],
  );
  assert.deepEqual(merged.map((s) => s.text), ["да и там", "Нет-нет, всё. Готово", "Да, да, хорошо"]);
});

test("drops a segment that repeats the speaker's previous one word for word", () => {
  const merged = mergeChannels(
    [seg(0, 1, "Извините."), seg(1, 2, "Извините."), seg(2, 3, "извините"), seg(5, 6, "Понял.")],
    [seg(10, 11, "А ее тема открыта?"), seg(11, 12, "А ее тема открыта?"), seg(13, 14, "Да.")],
  );
  assert.deepEqual(
    merged.map((s) => [s.speaker, s.text]),
    [
      ["me", "Извините."],
      ["me", "Понял."],
      ["them", "А ее тема открыта?"],
      ["them", "Да."],
    ],
  );
});

test("transcribeFile asks the speech server for timed segments", async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ segments: [{ start: 0, end: 2.5, text: " Привет" }] }));
  };
  const segments = await transcribeFile("http://127.0.0.1:8178/v1/", new Blob(["x"]), "mic.wav", { fetch });
  assert.deepEqual(segments, [{ start: 0, end: 2.5, text: "Привет" }]);
  assert.equal(calls[0].url, "http://127.0.0.1:8178/v1/audio/transcriptions");
  const form = calls[0].init.body;
  assert.equal(form.get("response_format"), "verbose_json");
  assert.equal(form.get("file").name, "mic.wav");
});

test("transcribeFile refuses an answer without timed segments", async () => {
  const answer = (body) => async () => new Response(JSON.stringify(body));
  await assert.rejects(
    transcribeFile("http://x/v1", new Blob(["x"]), "a.wav", { fetch: answer({ text: "Привет" }) }),
    /no timed segments/,
  );
  await assert.rejects(
    transcribeFile("http://x/v1", new Blob(["x"]), "a.wav", { fetch: answer({ segments: null }) }),
    /no timed segments/,
  );
  await assert.rejects(
    transcribeFile("http://x/v1", new Blob(["x"]), "a.wav", {
      fetch: answer({ segments: [{ start: "0", end: 1, text: "x" }] }),
    }),
    /no timed segments/,
  );
});

test("transcribeFile reports the server's error", async () => {
  const fetch = async () => new Response("model not loaded", { status: 500 });
  await assert.rejects(
    transcribeFile("http://x/v1", new Blob(["x"]), "a.wav", { fetch }),
    /500.*model not loaded/,
  );
});
