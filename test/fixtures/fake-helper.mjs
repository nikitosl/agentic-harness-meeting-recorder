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
say({ event: "started", channels: ["mic", "system"] });
const stop = () => {
  writeFileSync(args.mic, "mic-audio");
  writeFileSync(args.system, "system-audio");
  say({ event: "stopped" });
  process.exit(0);
};
if (mode !== "ignore-stop") {
  process.stdin.on("data", (data) => { if (String(data).includes("stop")) stop(); });
  process.on("SIGTERM", stop);
} else {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}
