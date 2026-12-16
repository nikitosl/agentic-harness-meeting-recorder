/**
 * Runs the native recording helper (native/meeting-recorder-helper.swift),
 * which records the microphone and the call audio of a meeting into
 * <dir>/mic.m4a and <dir>/system.m4a until it is told to stop.
 *
 * Protocol: the helper prints JSON lines — {"event":"started","channels":[...]},
 * {"event":"error","message":...}, {"event":"stopped"} — and stops on a
 * "stop" line on stdin or on SIGTERM.
 */
import { spawn as spawnProcess } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

export const HELPER_BINARY = fileURLToPath(
  new URL("../bin/meeting-recorder-helper", import.meta.url),
);

/** How long the helper gets to finish its files after "stop". */
const STOP_TIMEOUT_MS = 10_000;

export function startRecording({
  dir,
  binary = HELPER_BINARY,
  args = [],
  env = process.env,
  stopTimeoutMs = STOP_TIMEOUT_MS,
  spawn = spawnProcess,
}) {
  const child = spawn(
    binary,
    [...args, "record", "--mic", join(dir, "mic.m4a"), "--system", join(dir, "system.m4a")],
    { env, stdio: ["pipe", "pipe", "pipe"] },
  );
  let stopping = false;
  let lastError = "";
  const exitListeners = [];
  const exited = new Promise((resolve) => {
    child.on("exit", (code, signal) => {
      const info = { code, signal, expected: stopping, error: lastError };
      for (const listener of exitListeners) listener(info);
      resolve(info);
    });
  });

  const started = new Promise((resolve, reject) => {
    createInterface({ input: child.stdout }).on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.event === "started") resolve({ channels: message.channels ?? [] });
      if (message.event === "error") {
        lastError = String(message.message ?? "");
        reject(new Error(lastError || "The recording helper failed."));
      }
    });
    child.on("error", (error) => reject(error));
    exited.then(({ code, signal }) =>
      reject(new Error(lastError || `The recording helper exited with code ${code ?? signal}.`)),
    );
  });
  // A rejection nobody awaits yet must not crash the app.
  started.catch(() => {});

  return {
    process: child,
    started,
    onExit(listener) {
      exitListeners.push(listener);
    },
    async stop() {
      stopping = true;
      if (child.exitCode !== null || child.signalCode !== null) return exited;
      child.stdin.write("stop\n");
      const timer = setTimeout(() => child.kill("SIGKILL"), stopTimeoutMs);
      try {
        return await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
