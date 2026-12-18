#!/usr/bin/env node
// Stands in for the Swift helper: same arguments and JSON-lines protocol.
import { writeFileSync } from "node:fs";
const args = Object.fromEntries(
  process.argv.slice(3).reduce((pairs, arg, i, all) => (i % 2 ? pairs : [...pairs, [arg.replace(/^--/, ""), all[i + 1]]]), []),
);
const say = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const mode = process.env.FAKE_HELPER_MODE ?? "ok";
if (mode === "fail") {
  say({ event: "error", message: "System audio permission denied" });
  process.exit(2);
}
if (mode === "silent-exit") process.exit(3);
if (mode === "start-and-exit") {
  say({ event: "started", channels: ["mic"] });
  process.exit(0);
}
say({ event: "started", channels: ["mic", "system"] });
const stop = () => {
  writeFileSync(args.mic, "mic-audio");
  writeFileSync(args.system, "system-audio");
  if (mode === "write-errors") {
    say({ event: "stopped", frames: { mic: 0, system: 100 }, writeErrors: { mic: 12, system: 0 } });
    process.exit(3);
  }
  say({ event: "stopped", frames: { mic: 100, system: 100 }, writeErrors: { mic: 0, system: 0 } });
  process.exit(0);
};
if (mode === "close-stdin") {
  // Closes its stdin at once and stops only on SIGTERM.
  process.stdin.destroy();
  try { (await import("node:fs")).closeSync(0); } catch {}
  process.on("SIGTERM", stop);
  setInterval(() => {}, 1000);
} else if (mode !== "ignore-stop") {
  process.stdin.on("data", (data) => {
    if (String(data).includes("live on")) {
      say({ event: "chunk", channel: "system", file: `${args["live-dir"]}/system-1.wav`, start: 0, end: 3 });
    }
    if (String(data).includes("stop")) stop();
  });
  process.on("SIGTERM", stop);
} else {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}
