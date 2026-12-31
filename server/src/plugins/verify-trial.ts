/** Local developer checks. The entire trial, including the second VM, runs in a disposable child. */
import { isDeepStrictEqual } from "node:util";
import { Match, placementsOf } from "../arena/match.ts";
import type { SeatDriver } from "../arena/match.ts";
import { replayToState } from "../arena/replay.ts";
import type { GameEvent, GameModule } from "../games/types.ts";
import { coreEvents, optional, required } from "./contract.ts";
import { openSandbox } from "./sandbox.ts";
import { eventLimit, logBytes } from "./transport.ts";
import type { GamePlugin } from "./types.ts";

export type TrialOptions = { mode: "defaults" | "bots"; seats: number; seed: number };
export type Trial =
  | { ok: true; mode: TrialOptions["mode"]; actions: number; timeouts: number; events: number; views: number; warnings?: string[] }
  | { ok: false; mode: TrialOptions["mode"]; stage: string; issue: string; turn: number };

/** Only host-defined labels may appear in the report, even for failures in a private view. */
export async function verifyTrial(plugin: GamePlugin, source: string, options: TrialOptions): Promise<Trial> {
  const { seats, seed, mode } = options;
  let stage = "drivers";
  let issue = "";
  let turn = 0;
  let problemTurn: number | undefined;
  let match: Match | undefined;
  function mark(code: string) {
    if (issue) return;
    issue = code;
    problemTurn = match?.progress.turn ?? turn;
  }
  const failed = (code: string): Trial => ({
    ok: false, mode, stage, issue: issue || code, turn: problemTurn ?? turn,
  });
  function observe(game: GameModule<unknown>): GameModule<unknown> {
    for (const key of [...required, ...optional]) {
      const fn = game[key];
      if (fn) Object.assign(game, { [key]: (...args: unknown[]) => {
        try { return Reflect.apply(fn, game, args); }
        catch (error) { mark(key); throw error; }
      } });
    }
    return game;
  }

  try {
    const game = observe(plugin.game);
    const drivers = new Map<number, SeatDriver>();
    const ids = Array.from({ length: seats }, (_, i) => i + 1);
    for (const seat of ids) {
      const bot = mode === "bots" ? plugin.createBot!(seat - 1) : undefined;
      drivers.set(seat, {
        name: bot?.name ?? "default-" + seat,
        async act(view, submit) {
          turn = view.turn ?? turn;
          if (!view.you.active || !view.legal_actions.length) mark("legalActions");
          // Returning immediately without a move runs Match's actual timeout and validation path.
          if (!bot) return;
          try { await bot.act(view, submit); }
          catch { mark("bot_act_failed"); }
        },
        reset() {
          try { bot?.reset?.(); } catch { mark("bot_reset_failed"); }
        },
      });
    }

    stage = "match";
    match = new Match({ game, drivers, seed, botSeats: mode === "bots" ? ids : [], timeoutMs: 3000 });
    let bytes = 0;
    match.subscribe(event => {
      if (mode === "bots" && event.type === "timed_out") mark("bot_did_not_submit");
      bytes += Buffer.byteLength(JSON.stringify(event));
      if (event.seq >= eventLimit || bytes > logBytes) process.exit(1);
    });
    const result = await match.run();
    turn = match.progress.turn;
    if (issue || result.events.at(-1)?.type !== "match_ended") return failed("match_failed");
    const timeouts = result.events.filter(e => e.type === "timed_out").length;
    const actions = result.events.filter(e => e.type === "acted").length;
    if (!actions) return failed("no_actions");

    stage = "replay";
    // No shared module state, bot state or cached snapshots between the two executions.
    const replay = observe((await openSandbox(source)).game);
    const observed = result.events.filter(e => !coreEvents.has(e.type));
    let index = 0;
    function onEvent(event: GameEvent): void {
      const original = observed[index++];
      if (original?.type !== event.type || !isDeepStrictEqual(event.data ?? {}, original.data) ||
          !isDeepStrictEqual(event.visibility ?? "all", original.visibility)) mark("event_mismatch");
    }
    const { state, terminal } = replayToState(replay, result.events, result.events.length - 1, onEvent);
    if (issue || index !== observed.length) return failed("event_mismatch");
    if (!terminal) return failed("non_terminal");
    const scores = replay.scores(state);
    if (!isDeepStrictEqual(scores, result.scores)) return failed("score_mismatch");
    if (!isDeepStrictEqual(placementsOf(replay, state, ids, scores), result.placements)) return failed("rank_mismatch");

    stage = "views";
    let viewBytes = 0;
    const warnings: string[] = [];
    for (const viewer of [...ids, "spectator" as const]) {
      const live = match.viewFor(viewer);
      viewBytes += Buffer.byteLength(JSON.stringify({ ...live, history: [] }));
      if (viewBytes > logBytes) return failed("view_limit");
      if (viewer === "spectator" && Object.keys(live.private).length) warnings.push("spectator_private_visible");
      const snap = replay.viewOf(state, viewer, { submittedSeats: [] });
      if (live.phase !== replay.phase(state) || live.round !== replay.round(state) ||
          !isDeepStrictEqual(live.public, snap.public) || !isDeepStrictEqual(live.private, snap.private)) {
        return failed("view_mismatch");
      }
    }
    return { ok: true, mode, actions, timeouts, events: result.events.length,
      views: ids.length + 1, ...(warnings.length ? { warnings } : {}) };
  } catch {
    return failed("trial_failed");
  }
}
