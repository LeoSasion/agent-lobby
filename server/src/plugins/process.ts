import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { maxMessageBytes } from "./transport.ts";
import type { Job, Message, Output, Request, Update } from "./transport.ts";

const runner = new URL("./runner.ts", import.meta.url);
const reads = ["../", "../../node_modules/", "../../package.json"].map(path =>
  "--allow-fs-read=" + fileURLToPath(new URL(path, import.meta.url)));

// On Node versions without per-thread CPU accounting, compile the engine
// before evaluating plugin code. Lazy or background WASM compilation would
// otherwise consume the same 500 ms allowance as a game hook.
const engineFlags = typeof process.threadCpuUsage === "function"
  ? [] : ["--no-wasm-lazy-compilation", "--no-wasm-tier-up", "--no-wasm-dynamic-tiering"];

// Keep replay/inspection independent of live seats. Never queue unbounded work.
const active = { run: 0, replay: 0, inspect: 0, verify: 0 };
const capacity = { run: 8, replay: 2, inspect: 2, verify: 1 };
const liveByGame = new Map<string, number>();
export function hasRoom(id: string): boolean {
  return active.run < capacity.run && (liveByGame.get(id) ?? 0) < 4;
}
export class BusyError extends Error {
  constructor() { super("Game worker capacity reached"); }
}

export function startJob(job: Job, update?: (message: Update) => void) {
  const key = job.kind;
  if (active[key] >= capacity[key] || (key === "run" && !hasRoom(job.id))) throw new BusyError();
  if (Buffer.byteLength(JSON.stringify(job)) > maxMessageBytes) throw new Error("Game job too large");
  const child = fork(runner, [], {
    env: {},
    execArgv: [
      "--experimental-strip-types", "--max-old-space-size=64", "--max-semi-space-size=4",
      "--permission", "--no-addons", ...engineFlags, ...reads,
    ],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  active[key]++;
  if (key === "run") liveByGame.set(job.id, (liveByGame.get(job.id) ?? 0) + 1);
  let resolve!: (output: Output) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Output>((ok, fail) => { resolve = ok; reject = fail; });
  let closed = false;
  let result: Output | undefined;
  let error: Error | undefined;
  let released = false;
  // The IPC channel can disappear before the process exits. With a manually
  // disconnected channel, waiting for "close" alone can strand the slot.
  function release(): void {
    if (released) return;
    released = true;
    active[key]--;
    if (key === "run") {
      const remaining = liveByGame.get(job.id)! - 1;
      if (remaining) liveByGame.set(job.id, remaining);
      else liveByGame.delete(job.id);
    }
    stop();
    if (result) resolve(result);
    else reject(error ?? new Error("Game worker stopped"));
  }
  child.once("exit", release);
  child.once("close", release); // Includes failed spawns without an exit status.
  const lifetime = setTimeout(stop, key === "run" ? 30 * 60_000 : key === "verify" ? 60_000 : 20_000);
  // Allow a cold Node and WASM start. After the runner starts, missed
  // heartbeats interrupt a stalled match independently of the game's own timers.
  let watchdog = setTimeout(stop, 15_000);
  let started = false;

  function stop(): void { end(); }
  function end(output?: Output, detail?: string): void {
    if (closed) return;
    closed = true;
    clearTimeout(lifetime);
    clearTimeout(watchdog);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    result = output;
    if (!output) error = new Error(detail ?? "Game worker stopped");
  }
  function send(request: Job | Request): void {
    if (closed) return;
    try {
      child.send(request, err => { if (err) stop(); });
    } catch { stop(); }
  }
  child.on("error", stop);
  child.on("disconnect", stop);
  child.on("message", (message: Message) => {
    if (closed) return;
    try {
      switch (message.kind) {
        case "failed": return end(undefined, message.detail);
        case "heartbeat":
          if (!started) {
            started = true;
            clearTimeout(watchdog);
            watchdog = setTimeout(stop, key === "verify" ? 60_000 : 5000);
          } else watchdog.refresh();
          return;
        case "inspected": case "verified": case "done": case "replayed": return end(message);
        default:
          // A bot-only game can emit events in successive microtasks without a timer tick.
          if (message.kind === "event") watchdog.refresh();
          update?.(message);
      }
    } catch { stop(); }
  });
  send(job);
  return { promise, send, stop };
}
