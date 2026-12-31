import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMatch } from "../arena/lobby.ts";
import { Gateway } from "../gateway/http.ts";
import race from "../../examples/star-race.mjs";

const secret = "private-card-78";
function broken() {
  throw new Error(secret);
}

for (const hook of [
  "init", "initialEvents", "isTerminal", "phase", "round", "activeSeats", "viewOf",
  "seatAlive", "legalActions", "validate", "timeoutAction", "actionVisibility",
  "apply", "scores", "placements",
]) {
  test(`a throwing ${hook} hook ends the match once without exposing the exception`, async () => {
    let calls = 0;
    const game = { ...race.game, [hook]() { calls++; broken(); } };
    const drivers = [race.createBot(0), race.createBot(1)];
    if (hook === "timeoutAction") drivers[0].act = async () => {};
    const match = createMatch({ game, drivers });
    const result = await match.run();
    assert.equal(match.isFinished(), true);
    assert.equal(result, match.currentResult());
    assert.equal(result.events.at(-1).type, "match_failed");
    assert.equal(result.events.filter(e => ["match_failed", "match_ended"].includes(e.type)).length, 1);
    assert.ok(!JSON.stringify(result).includes(secret));
    for (const viewer of [1, "spectator"]) {
      const view = match.viewFor(viewer);
      assert.equal(view.public.failed, true);
      assert.equal(view.deadline_ms, null);
      assert.equal(view.you.active, false);
      assert.deepEqual(view.legal_actions, []);
      assert.ok(!JSON.stringify(view).includes(secret));
    }
    assert.equal(calls, 1);
    await assert.rejects(match.run(), /already run/);
  });
}

test("validation failure from a later request releases other waiting seats", { timeout: 1000 }, async () => {
  let submit;
  let resets = 0;
  const drivers = [1, 2].map(seat => ({
    name: String(seat),
    act(_view, send) {
      if (seat === 2) submit = send;
      return new Promise(() => {});
    },
    reset() { resets++; },
  }));
  const game = { ...race.game, activeSeats: () => [1, 2], validate: broken };
  const match = createMatch({ game, drivers, timeoutMs: 3000 });
  const pending = match.run();
  assert.equal(submit({ type: "drift" }).error, "MATCH_FINISHED");
  const result = await pending;
  assert.equal(result.events.at(-1).type, "match_failed");
  assert.equal(resets, 2);
});

test("a view failure releases a seat whose driver already started", { timeout: 1000 }, async () => {
  let reset = false;
  const game = {
    ...race.game,
    activeSeats: () => [1, 2],
    viewOf(state, viewer) {
      if (viewer === 2) broken();
      return race.game.viewOf(state, viewer);
    },
  };
  const pending = { name: "waiting", act: () => new Promise(() => {}), reset() { reset = true; } };
  const match = createMatch({ game, drivers: [pending, race.createBot(1)], timeoutMs: 3000 });
  assert.equal((await match.run()).events.at(-1).type, "match_failed");
  assert.equal(reset, true);
});

test("a driver error still uses the game's normal timeout action", async () => {
  const drivers = [race.createBot(0), race.createBot(1)];
  drivers[0].act = broken;
  const result = await createMatch({ game: race.game, drivers }).run();
  assert.ok(result.events.some(e => e.type === "timed_out"));
  assert.equal(result.events.at(-1).type, "match_ended");
  assert.ok(!JSON.stringify(result).includes(secret));
});

test("plain host functions cannot masquerade as an isolated installation", () => {
  const entry = { ...race, source: "installed", rulesId: "example", records: "session", warmup: false };
  assert.throws(() => new Gateway(undefined, { catalog: [entry] }), /loadCatalog/);
});

test("invalid plugin scores never reach a ranked leaderboard", async t => {
  const dir = await mkdtemp(join(tmpdir(), "arena-scores-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const scores of [
    null, [0, 1, 2], { 1: 1 }, { 1: NaN, 2: 0 }, { 1: 0, 2: Infinity }, { 1: "1", 2: 0 },
  ]) {
    const plugin = {
      ...race, source: "embedded", rulesId: "star_race@invalid", records: "ranked", warmup: false,
      game: { ...race.game, scores: () => scores },
    };
    const gw = new Gateway(join(dir, "state.json"), { catalog: [plugin] });
    await gw.ready;
    const id = gw.startBotMatch(race.game.meta.id);
    await new Promise(resolve => setImmediate(resolve));
    const rm = gw.matches.get(id);
    assert.equal(rm.result.events.at(-1).type, "match_failed");
    assert.deepEqual(rm.result.scores, {});
    assert.equal(rm.ratings, null);
    assert.deepEqual(gw.ratings.export(), {});
  }
});

test("valid finite scores retain their scale and are captured before the plugin can mutate them", async () => {
  const scores = { 1: -0.125, 2: 39 };
  const game = { ...race.game, scores: () => scores };
  const result = await createMatch({ game, drivers: [race.createBot(0), race.createBot(1)] }).run();
  scores[1] = NaN;
  assert.equal(result.events.at(-1).type, "match_ended");
  assert.deepEqual(result.scores, { 1: -0.125, 2: 39 });
});

test("timeout and accepted move copies always use the same private audience", async () => {
  let requests = 0;
  const game = { ...race.game, actionVisibility: (_state, seat) => ++requests === 1 ? { seats: [seat] } : "all" };
  const match = createMatch({ game, drivers: [1, 2].map(n => ({ name: String(n), async act() {} })) });
  const result = await match.run();
  const moves = result.events.filter(e => e.type === "acted" || e.type === "timed_out");
  assert.equal(requests, moves.length / 2);
  assert.deepEqual(moves[0].visibility, { seats: [1] });
  assert.deepEqual(moves[0].visibility, moves[1].visibility);
  const publicEvents = match.eventsFor("spectator");
  assert.ok(!publicEvents.includes(moves[0]) && !publicEvents.includes(moves[1]));
});
