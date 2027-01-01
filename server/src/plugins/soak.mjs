import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { hashEvents } from "../arena/event-store.ts";
import { createMatch } from "../arena/lobby.ts";
import { loadCatalog } from "./catalog.ts";
import { replayFrame } from "./isolated.ts";

const usage = "npm run soak:games -- [--rounds N] [--interval-ms N]";
const write = data => console.log(JSON.stringify({ at: new Date(), ...data }));
const now = () => Math.round(performance.now());

function options() {
  const { values } = parseArgs({ options: {
    rounds: { type: "string", default: "4" }, "interval-ms": { type: "string", default: "0" },
  } });
  const integer = (s, min, max) => {
    if (!/^(0|[1-9][0-9]*)$/.test(s) || +s < min || +s > max) throw new Error(usage);
    return +s;
  };
  return { rounds: integer(values.rounds, 1, 100000), interval: integer(values["interval-ms"], 0, 3600000) };
}

// A private fixture, independent of the operator's catalog, keys and match data.
async function prepare(root) {
  const source = await readFile(new URL("../../examples/star-race.mjs", import.meta.url), "utf8");
  const bad = source.replace('"star_race"', '"broken"').replace("init(seats) {", 'init(seats) { throw Error("fixture");');
  assert.ok(bad.includes('throw Error("fixture")'));
  const path = join(root, "games.json");
  await writeFile(join(root, "race.mjs"), source);
  await writeFile(join(root, "broken.mjs"), bad);
  await writeFile(path, JSON.stringify({ games: [
    { id: "star_race", module: "./race.mjs", version: "1.0.0" },
    { id: "broken", module: "./broken.mjs", version: "1.0.0" },
    { id: "othello" },
  ] }));
  return loadCatalog(path);
}

function table(entry) {
  return createMatch({
    game: entry.game, drivers: [entry.createBot(0), entry.createBot(1)], botSeats: [1, 2], seed: 138,
  });
}

async function soak({ rounds, interval }) {
  const root = await mkdtemp(join(tmpdir(), "arena-soak-"));
  const started = now();
  const stats = { rounds: 0, installed: 0, builtin: 0, replays: 0, faults: 0, spawned: 0, closed: 0 };
  const workers = new Set();
  function observe({ process: child }) {
    stats.spawned++;
    workers.add(child);
    child.once("close", () => { stats.closed++; workers.delete(child); });
  }
  subscribe("child_process", observe);
  let stage = "catalog";
  try {
    const [race, broken, builtin] = await prepare(root);
    let expected;
    for (let n = 1; n <= rounds; n++) {
      stage = "match";
      const start = now();
      const match = table(race);
      const [result, local] = await Promise.all([match.run(), table(builtin).run()]);
      const matchMs = now() - start;
      stage = "builtin";
      assert.equal(local.events.at(-1).type, "match_ended");
      stats.builtin++;
      stage = "installed";
      assert.equal(result.events.at(-1).type, "match_ended");
      stage = "spectator";
      const view = await match.readView("spectator");
      assert.equal(view.public.position, 11);
      assert.equal(view.public.winner, 1);
      stage = "event_hash";
      expected ??= hashEvents(result.events);
      assert.equal(hashEvents(result.events), expected);
      stats.installed++;
      if (n % 4 === 1) {
        stage = "replay";
        const frame = await replayFrame(race.game, {
          matchId: match.id, events: result.events, upto: result.events.length - 1, viewer: "spectator", finished: true,
        });
        assert.deepEqual(frame.public, view.public);
        assert.deepEqual(frame.result, view.result);
        stats.replays++;
      }
      if (n % 4 === 3) {
        stage = "fault";
        const failed = await table(broken).run();
        assert.equal(failed.events.at(-1).type, "match_failed");
        assert.deepEqual(failed.scores, {});
        stats.faults++;
      }
      stage = "cleanup";
      // Job promises resolve at exit, while the stdio close notification may come later.
      for (let i = 0; workers.size && i < 100; i++) await delay(30);
      assert.equal(workers.size, 0);
      assert.equal(stats.spawned, 2 + stats.installed + stats.replays + stats.faults);
      assert.equal(stats.spawned, stats.closed);
      global.gc?.();
      const { heapUsed, rss } = process.memoryUsage();
      stats.rounds = n;
      write({ round: n, match_ms: matchMs, heap_bytes: heapUsed, rss_bytes: rss, live: workers.size });
      const rest = interval - (now() - start);
      if (n < rounds && rest > 0) await delay(rest);
    }
    write({ ok: true, ...stats, elapsed_ms: now() - started });
  } catch {
    write({ ok: false, stage, ...stats, elapsed_ms: now() - started, live: workers.size });
    process.exitCode = 1;
  } finally {
    unsubscribe("child_process", observe);
    await rm(root, { recursive: true, force: true });
  }
}

let config;
try { config = options(); }
catch { write({ ok: false, stage: "arguments", usage }); process.exitCode = 2; }
if (config) await soak(config);
