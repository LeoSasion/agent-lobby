import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Match } from "../arena/match.ts";
import { replayToState } from "../arena/replay.ts";
import { mulberry32 } from "../rng.ts";
import { validatePlugin } from "./contract.ts";
import { openSandbox } from "./sandbox.ts";
import { checked } from "./sandbox-values.ts";

const race = await readFile(new URL("../../examples/star-race.mjs", import.meta.url), "utf8");
const fixture = race.replace("export default {", "const plugin = {");
const source = overrides => fixture + "\n" + overrides + "\nexport default plugin;";

test("module code and hooks have no host capabilities, clock or independent random stream", async () => {
  const { game } = await openSandbox(source(`
    const loaded = await import("node:fs").then(() => true, () => false);
    game.viewOf = () => ({
      public: {
        loaded,
        globals: [typeof process, typeof require, typeof fetch, typeof Date, typeof Math.random,
          typeof WebAssembly, typeof Worker, typeof setTimeout, typeof Buffer],
      },
      private: {},
    });
  `));
  const state = game.init([1, 2], mulberry32(0));
  const view = game.viewOf(state, "spectator");
  assert.equal(view.public.loaded, false);
  assert.deepEqual(view.public.globals, Array(9).fill("undefined"));
});

test("the VM retains cyclic state while replay consumes exactly the same seeded RNG stream", async () => {
  const module = source(`
    const move = game.apply;
    game.init = (seats, rng) => {
      const state = { seats, pilot: seats[0], position: 0, moves: 0, winner: null, draws: new Map([[0, rng()]]) };
      state.self = state;
      return state;
    };
    game.initialEvents = () => [{ type: "draw", data: {}, visibility: { seats: [1] } }];
    game.apply = (state, seat, action, rng) => {
      const result = move(state, seat, action);
      result.state.draws.set(result.state.moves, rng());
      result.state.self = result.state;
      return result;
    };
    game.viewOf = (state, viewer, ctx) => {
      if (state.self !== state) throw Error("lost reference");
      return {
        public: { position: state.position, draws: [...state.draws.values()] },
        private: { viewer, submitted: ctx?.submittedSeats },
      };
    };
    game.seatAlive = () => true;
    game.placements = () => [{ seat: 1, rank: 1 }, { seat: 2, rank: 2 }];
    game.actionVisibility = (_, seat) => ({ seats: [seat] });
  `);
  const plugin = await openSandbox(module);
  validatePlugin(plugin, "star_race");
  const drivers = new Map([[1, plugin.createBot(0)], [2, plugin.createBot(1)]]);
  const match = new Match({ game: plugin.game, drivers, seed: 157 });
  const result = await match.run();
  assert.equal(result.events.at(-1).type, "match_ended");
  assert.ok(!result.events.some(e => e.type === "timed_out"));
  assert.deepEqual(result.placements, [{ seat: 1, rank: 1 }, { seat: 2, rank: 2 }]);
  assert.ok(!match.eventsFor("spectator").some(e => ["acted", "draw"].includes(e.type)));
  const final = match.viewFor(1);
  const rng = mulberry32(157);
  assert.deepEqual(final.public, { position: 11, draws: Array.from({ length: 6 }, rng) });
  assert.deepEqual(final.private, { viewer: 1, submitted: [] });
  const { game } = await openSandbox(module);
  const { state, terminal } = replayToState(game, result.events, result.events.length - 1);
  assert.equal(terminal, true);
  assert.equal(typeof state, "symbol");
  assert.deepEqual(game.viewOf(state, 1).public, final.public);
});

test("async bot retries through synchronous validation and cannot reuse an old submit callback", async () => {
  const plugin = await openSandbox(source(`
    plugin.createBot = index => {
      let old;
      return { name: "pilot" + index, async act(view, submit) {
        await Promise.resolve();
        if (old) {
          let refused = false;
          try { old({ type: "drift" }); } catch { refused = true; }
          if (!refused) throw Error("stale callback ran");
        }
        old = submit;
        const rejection = submit({ type: "invalid" });
        if (rejection.ok || rejection.error !== "ILLEGAL_ACTION") throw Error("validation bypass");
        await Promise.resolve();
        submit({ type: rejection.legal_actions[0].type }, { turn: view.turn, reasoning: "corrected" });
      } };
    };
  `));
  const drivers = new Map([[1, plugin.createBot(0)], [2, plugin.createBot(1)]]);
  const result = await new Match({ game: plugin.game, drivers }).run();
  const moves = result.events.filter(e => e.type === "acted");
  assert.equal(moves.length, 11);
  assert.ok(moves.every(e => e.data.reasoning === "corrected" && e.data.action.type === "drift"));
});

test("only bounded data crosses the bridge, and a guest cannot mutate an input or invoke stale rng", async () => {
  const { game } = await openSandbox(source(`
    let saved;
    game.init = (seats, rng) => { saved = rng; seats.length = 0; return {}; };
    game.validate = (_, seat, action) => { action.type = "changed"; return { ok: true }; };
    game.viewOf = (_, viewer) => {
      if (viewer === 1) saved();
      const publicData = viewer === 2 ? "🚀".repeat(70000) : Array(40).fill(0).reduce(x => [x], 0);
      return { public: { publicData }, private: {} };
    };
  `));
  const seats = [1, 2];
  const state = game.init(seats, mulberry32(1));
  const action = { type: "drift" };
  assert.equal(game.validate(state, 1, action).ok, true);
  assert.deepEqual(action, { type: "drift" });
  assert.deepEqual(seats, [1, 2]);
  for (const viewer of [1, 2, "spectator"]) assert.throws(() => game.viewOf(state, viewer));
  assert.throws(() => game.validate(state, 1, { type: "drift", extra: "x".repeat(262144) }));
});

test("oversized sources, pending jobs and throwing exports fail at inspection without leaking details", async () => {
  for (const invalid of [
    " ".repeat(1024 * 1024) + race,
    "await new Promise(() => {});" + race,
    "for (let i = 0; i < 1000; i++) await Promise.resolve();" + race,
    source('Object.defineProperty(plugin, "author", { get() { throw Error("secret"); } });'),
  ]) {
    await assert.rejects(openSandbox(invalid), error => !String(error).includes("secret"));
  }
});

test("a bot exception allows fallback, but exceeding the CPU budget retires the whole VM", async () => {
  const plugin = await openSandbox(source(`
    plugin.createBot = index => ({
      name: "pilot",
      async act() {
        if (!index) throw Error("ordinary failure");
        let sum = 0;
        for (let i = 0; i < 100_000_000; i++) sum += i;
        return sum;
      },
    });
  `));
  const state = plugin.game.init([1, 2], mulberry32(0));
  const fallback = () => plugin.game.timeoutAction(state, 1);
  await assert.rejects(plugin.createBot(0).act({}, assert.fail));
  assert.deepEqual(fallback(), { type: "drift" });
  await assert.rejects(plugin.createBot(1).act({}, assert.fail));
  assert.throws(fallback);
  assert.throws(() => plugin.createBot(0));
});

test("hook results enforce seat, visibility, event and terminal contracts", () => {
  const check = (key, bad) => assert.throws(() => checked(key, bad, [1, 2]), /Invalid plugin response/);
  for (const type of ["acted", "timed_out", "phase_started", "match_started", "match_ended", "match_failed"]) {
    check("initialEvents", [{ type }]);
  }
  check("initialEvents", [{ type: "won", visibility: { seats: "1" } }]);
  check("actionVisibility", { seats: [3] });
  check("activeSeats", [1, 1]);
  check("phase", "");
  check("round", 1.5);
  check("seatAlive", 0);
  check("validate", { ok: "true" });
  check("timeoutAction", {});
  check("legalActions", [{ type: "drift", schema: [] }]);
  check("viewOf", { public: {}, private: null });
  check("placements", [{ seat: 2, rank: 1 }, { seat: 2, rank: 2 }]);
  check("isTerminal", "yes");
  check("scores", { 1: 0, 2: null });
});
