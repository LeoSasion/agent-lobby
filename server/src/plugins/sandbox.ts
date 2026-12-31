import { DefaultIntrinsics, newQuickJSWASMModule, Scope } from "quickjs-emscripten";
import type { QuickJSHandle as Handle, VmCallResult } from "quickjs-emscripten";
import type { SeatDriver } from "../arena/match.ts";
import type { SeatId } from "../protocol.ts";
import type { Rng } from "../rng.ts";
import type { GamePlugin } from "./types.ts";
import { optional, required } from "./contract.ts";
import { check, checkAction, checked, checkOptions, decode } from "./sandbox-values.ts";

const sourceBytes = 1024 * 1024;
const messageBytes = 256 * 1024;

// Don't stringify or inspect guest exceptions. Their properties may be getters,
// and even legitimate error messages can contain private hands or roles.
function unwrap(result: VmCallResult<Handle>): Handle {
  if (result.error) {
    result.error.dispose();
    throw new Error("Plugin call failed");
  }
  return result.value;
}

/**
 * One disposable child process per inspection, match or replay. Only this child
 * loads QuickJS. Persistent handles live until it exits; a Scope releases all
 * temporary handles after each call. No Node objects or module loader are exposed.
 */
export async function openSandbox(source: string): Promise<GamePlugin> {
  check(Buffer.byteLength(source) <= sourceBytes && !source.includes("\0"));
  const wasm = await newQuickJSWASMModule();
  const vm = wasm.newContext({ intrinsics: { ...DefaultIntrinsics, Date: false } });
  const rt = vm.runtime;
  rt.removeModuleLoader();
  rt.setMemoryLimit(16 * 1024 * 1024);
  rt.setMaxStackSize(512 * 1024);
  // Account for the JS execution thread, excluding background compilation of
  // the WASM engine. Older Node builds may only have whole-process counters.
  const usage = process.threadCpuUsage ?? process.cpuUsage;
  let budget: { wallMs: number; cpu: NodeJS.CpuUsage } | undefined;
  let exhausted = false;
  function expired() {
    if (!budget) return false;
    const { user, system } = usage(budget.cpu);
    return user + system >= 500_000 || performance.now() >= budget.wallMs;
  }
  rt.setInterruptHandler(expired);

  // submit() calls Match synchronously, which calls validate() in this very VM.
  // Nested calls share the outer budget and may not advance the job queue.
  function run<T>(fn: (scope: Scope) => T): T {
    check(!exhausted);
    const outer = budget;
    // Leave room for OS scheduling delays on a busy planet. Limit actual CPU
    // consumption separately, with a wall-clock backstop.
    budget ??= { wallMs: performance.now() + 2000, cpu: usage() };
    let result: T;
    try {
      result = Scope.withScope(fn);
    } finally {
      // Match normally recovers from a faulty bot with a default move. Never
      // allow an over-budget bot to repeat that cost on every subsequent turn.
      exhausted ||= expired() || (!outer && rt.hasPendingJob());
      budget = outer;
    }
    check(!exhausted);
    return result;
  }

  // Top-level await and async bot.act can only wait for local microtasks.
  function settled(scope: Scope, value: Handle, allowAsync = false): Handle {
    if (allowAsync && rt.hasPendingJob()) {
      const jobs = rt.executePendingJobs(512);
      if (jobs.error) {
        jobs.error.dispose();
        throw new Error("Plugin job failed");
      }
      check(!rt.hasPendingJob());
    }
    const state = vm.getPromiseState(value);
    if (state.type === "rejected") state.error.dispose();
    check(state.type === "fulfilled");
    if (state.notAPromise) return value;
    scope.manage(state.value);
    check(allowAsync);
    return state.value;
  }

  // Capture these intrinsics before evaluating any plugin. Pass data through
  // JSON strings, never by evaluating source built from a player's input.
  const parse = unwrap(vm.evalCode("delete Math.random; JSON.parse"));
  const stringify = unwrap(vm.evalCode(`(encode => value => {
    const json = encode(value);
    if (json === undefined || json.length > ${messageBytes}) throw 0;
    return json;
  })(JSON.stringify)`));
  const get = unwrap(vm.evalCode("(object, key) => object[key]"));
  function property(object: Handle, key: string): Handle {
    return vm.newString(key).consume(k => unwrap(vm.callFunction(get, vm.undefined, object, k)));
  }
  function toGuest(value: unknown): Handle {
    if (value === undefined) return vm.undefined;
    const data = JSON.stringify(value);
    check(typeof data === "string" && Buffer.byteLength(data) <= messageBytes);
    return vm.newString(data).consume(s => unwrap(vm.callFunction(parse, vm.undefined, s)));
  }
  function fromGuest(value: Handle): unknown {
    if (vm.typeof(value) === "undefined") return undefined;
    const text = unwrap(vm.callFunction(stringify, vm.undefined, value)).consume(h => vm.getString(h));
    check(Buffer.byteLength(text) <= messageBytes);
    return decode(text);
  }

  function createBot(plugin: Handle, factory: Handle, index: number): SeatDriver {
    return run(scope => {
      const bot = settled(scope, unwrap(vm.callFunction(factory, plugin, scope.manage(vm.newNumber(index)))));
      const name = property(bot, "name").consume(fromGuest);
      const act = property(bot, "act");
      const reset = property(bot, "reset");
      check(typeof name === "string" && name.trim() && name.length <= 128 && vm.typeof(act) === "function");
      check(vm.typeof(reset) === "undefined" || vm.typeof(reset) === "function");
      return {
        name,
        async act(view, submit) {
          run(scope => {
            let active: typeof submit | undefined = submit;
            let submitting = false;
            let attempts = 0;
            const callback = scope.manage(vm.newFunction("submit", (action, options) => {
              check(active && !submitting && action && ++attempts <= 64);
              submitting = true;
              try {
                const move = fromGuest(action);
                const opts = options && fromGuest(options);
                checkAction(move);
                checkOptions(opts);
                return toGuest(active(move, opts));
              } finally {
                submitting = false;
              }
            }));
            try {
              const args = [scope.manage(toGuest(view)), callback];
              settled(scope, scope.manage(unwrap(vm.callFunction(act, bot, args))), true);
            } finally {
              active = undefined; // Retained callbacks cannot submit for a previous step.
            }
          });
        },
        reset: vm.typeof(reset) === "function" ? () => run(scope => {
          settled(scope, scope.manage(unwrap(vm.callFunction(reset, bot))));
        }) : undefined,
      };
    });
  }

  try {
    return run(scope => {
      const exports = settled(scope, scope.manage(unwrap(vm.evalCode(source, "game.mjs", { type: "module" }))), true);
      const plugin = property(exports, "default");
      const rules = property(plugin, "game");
      // The child calls validatePlugin on this descriptor before any match starts.
      const game = { meta: property(rules, "meta").consume(fromGuest) } as GamePlugin["game"];
      const descriptor = { game } as GamePlugin;
      for (const key of ["apiVersion", "author", "version", "minPhaseMs", "factions"]) {
        const value = property(plugin, key).consume(fromGuest);
        if (value !== undefined) Object.assign(descriptor, { [key]: value });
      }
      const factory = property(plugin, "createBot");
      if (vm.typeof(factory) !== "undefined") {
        check(vm.typeof(factory) === "function");
        descriptor.createBot = index => createBot(plugin, factory, index);
      }

      // The state may have cycles, methods or Maps. Keep it in the VM. Match
      // and replay receive an opaque marker for the current state only.
      let state: Handle;
      let marker: symbol;
      let seats: SeatId[];
      let random: Rng | undefined;
      const rng = vm.newFunction("rng", () => {
        check(random);
        return vm.newNumber(random());
      });
      function replaceState(next: Handle) {
        state?.dispose();
        state = next;
        return marker = Symbol();
      }

      for (const key of [...required, ...optional]) {
        const fn = property(rules, key);
        if (vm.typeof(fn) === "undefined") continue;
        check(vm.typeof(fn) === "function");
        const call = (...args: unknown[]) => run(scope => {
          const init = key === "init";
          if (init) seats = [...args[0] as SeatId[]];
          else check(state && args.shift() === marker);
          const useRng = init || key === "apply";
          const generator = useRng ? args.pop() as Rng : undefined;
          const params = args.map(arg => scope.manage(toGuest(arg)));
          if (!init) params.unshift(state);
          if (useRng) params.push(rng);
          let result: Handle;
          random = generator;
          try {
            result = settled(scope, scope.manage(unwrap(vm.callFunction(fn, rules, params))));
          } finally {
            random = undefined;
          }
          if (init) return replaceState(result.dup());
          if (key === "apply") {
            const events = checked("initialEvents", property(result, "events").consume(fromGuest), seats);
            return { state: replaceState(property(result, "state")), events };
          }
          return checked(key, fromGuest(result), seats);
        });
        Object.assign(game, { [key]: call });
      }
      return descriptor;
    });
  } catch {
    throw new Error("Cannot load standalone game module");
  }
}
