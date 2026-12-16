/**
 * Runs the native recording helper (native/meeting-recorder-helper.swift),
 * which records the microphone and the call audio of a meeting into
 * <dir>/mic.m4a and <dir>/system.m4a until it is told to stop.
 *
 * Protocol: the helper prints JSON lines — {"event":"started","channels":[...]},
 * {"event":"warning",...}, {"event":"error","message":...},
 * {"event":"stopped","frames":{...},"writeErrors":{...}} — and stops on a
 * "stop" line on stdin or on SIGTERM. It exits 3 when audio could not be
 * written.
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

/** Why a finished recording is not usable, or "" when it is. */
function failure({ code, signal, error, writeErrors, expected }) {
  const broken = Object.entries(writeErrors ?? {}).filter(([, count]) => count > 0);
  if (broken.length) {
    return `Audio could not be written: ${broken.map(([channel, count]) => `${channel} ${count} times`).join(", ")}.`;
  }
  if (error) return error;
  if (!expected) return `The recording helper stopped unexpectedly (code ${code ?? signal}).`;
  if (code !== 0) return `The recording helper exited with code ${code ?? signal}.`;
  return "";
}

/**
 * Start recording into `dir`. `started` resolves with the recorded channels
 * or rejects when the helper cannot start; `stop()` always resolves, with
 * `{ok, error, frames, code, signal}`; `onExit(listener)` is called when the
 * helper exits, also if it already has.
 */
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
  // Whether the helper was asked to stop when it actually exited; the result
  // itself waits for "close", which can come after a later stop().
  let stoppingAtExit = null;
  let lastError = "";
  let stats = {};
  let result = null;
  const exitListeners = [];
  let resolveExited;
  const exited = new Promise((resolve) => {
    resolveExited = resolve;
  });

  /**
   * Settle once: on "close", which comes after stdout has delivered the last
   * line (the final statistics), or on a spawn "error" when nothing started.
   */
  const finish = ({ code = null, signal = null, error = lastError }) => {
    if (result) return;
    const info = {
      code,
      signal,
      error,
      expected: stoppingAtExit ?? stopping,
      frames: stats.frames ?? {},
      writeErrors: stats.writeErrors ?? {},
    };
    const problem = failure(info);
    result = { ...info, ok: problem === "", error: problem };
    for (const listener of exitListeners) listener(result);
    resolveExited(result);
  };
  child.on("exit", () => {
    stoppingAtExit = stopping;
  });
  child.on("close", (code, signal) => finish({ code, signal }));
  // The helper may close its stdin before "stop" is written; a write error
  // there must not take the app down.
  child.stdin?.on("error", () => {});
  child.on("error", (error) => {
    lastError = lastError || error.message;
    // A process that never started emits no "exit".
    if (child.pid === undefined) finish({ error: error.message });
  });

  const started = new Promise((resolve, reject) => {
    if (child.stdout) {
      createInterface({ input: child.stdout }).on("line", (line) => {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          return;
        }
        if (message.event === "started") resolve({ channels: message.channels ?? [] });
        if (message.event === "stopped") stats = message;
        if (message.event === "error") {
          lastError = String(message.message ?? "");
          reject(new Error(lastError || "The recording helper failed."));
        }
      });
    }
    exited.then((info) =>
      reject(new Error(info.error || `The recording helper exited with code ${info.code ?? info.signal}.`)),
    );
  });
  // A rejection nobody awaits yet must not crash the app.
  started.catch(() => {});

  return {
    process: child,
    started,
    onExit(listener) {
      if (result) queueMicrotask(() => listener(result));
      else exitListeners.push(listener);
    },
    async stop() {
      stopping = true;
      if (result) return result;
      // If "stop" cannot be written (the helper closed its stdin), SIGTERM.
      if (child.stdin?.writable) {
        child.stdin.write("stop\n", (error) => error && child.kill("SIGTERM"));
      } else {
        child.kill("SIGTERM");
      }
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        // Even a kill may not produce "exit" for a process that is gone.
        setTimeout(() => finish({ error: "The recording helper did not stop." }), stopTimeoutMs);
      }, stopTimeoutMs);
      try {
        return await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
