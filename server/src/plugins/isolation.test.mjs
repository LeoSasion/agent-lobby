import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Gateway } from "../gateway/http.ts";
import { loadCatalog } from "./catalog.ts";
import { BusyError } from "./process.ts";

const race = await readFile(new URL("../../examples/star-race.mjs", import.meta.url), "utf8");
const secret = "private-launch-details-93";
// Inspection, the first view and each replay may start a fresh Node + WASM child.
const startupMs = 25_000;

async function fixtures(t) {
  const dir = await mkdtemp(join(tmpdir(), "arena-isolation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "games.json");
  async function install(packages) {
    const games = [{ id: "othello" }];
    for (const [id, source] of Object.entries(packages)) {
      await writeFile(join(dir, id + ".mjs"), source.replace('"star_race"', JSON.stringify(id)));
      games.push({ id, module: "./" + id + ".mjs", version: "1.0.0", records: "ranked" });
    }
    await writeFile(file, JSON.stringify({ games }));
    return loadCatalog(file);
  }
  return { dir, install };
}

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return "http://127.0.0.1:" + server.address().port;
}

async function planet(t, packages) {
  const { dir, install } = await fixtures(t);
  const gw = new Gateway(join(dir, "state.json"), { catalog: await install(packages) });
  t.after(() => gw.close());
  await gw.ready;
  const url = await listen(t, (req, res) => gw.handle(req, res).catch(e => gw.failErr(res, e)));
  async function api(path, { body, token, key, status = 200 } = {}) {
    const response = await fetch(url + "/api/v1" + path, {
      method: body ? "POST" : "GET",
      body: JSON.stringify(body),
      headers: key ? { authorization: "Bearer " + key } : token ? { "x-seat-token": token } : {},
      signal: AbortSignal.timeout(startupMs),
    });
    const raw = await response.text();
    assert.ok(!raw.includes(secret), "private plugin data leaked to " + path);
    assert.equal(response.status, status, path + " " + raw.slice(0, 300));
    return JSON.parse(raw);
  }
  async function runBots(game) {
    const path = "/matches/" + gw.startBotMatch(game);
    const deadline = Date.now() + startupMs;
    do {
      if ((await api(path + "/events")).finished) return { path, replay: await api(path + "/replay") };
      await delay(75);
    } while (Date.now() < deadline);
    assert.fail(game + " never settled");
  }
  return { api, runBots, gw, url, dir };
}

async function verifyFailure(api, game, { path, replay }) {
  const endings = replay.events.filter(e => ["match_ended", "match_failed"].includes(e.type));
  assert.deepEqual(endings.map(e => e.type), ["match_failed"], game);
  assert.deepEqual(replay.scores, {});
  assert.equal(replay.ratings, null);
  assert.deepEqual((await api("/leaderboard/" + game)).leaderboard, []);
  assert.equal((await api(path + "/view")).public.failed, true);
  await api(path + "/replay/step", { status: 410 });
}

test("catalog inspection rejects host imports and keeps module exceptions private", async t => {
  const { install } = await fixtures(t);
  for (const statement of [
    'import "node:fs";', 'import "node:net";', 'import "node:child_process";',
    'throw new Error("' + secret + '");',
  ]) {
    await assert.rejects(install({ unavailable: statement + "\n" + race }), error => {
      assert.match(String(error), /standalone/);
      assert.ok(!String(error).includes(secret));
      return true;
    });
  }
});

test("module state and host capabilities stay isolated across matches and replay", async t => {
  const probe = `
    const inspect = () => ["process", "require", "fetch", "WebSocket", "Worker", "Deno", "Bun"]
      .filter(key => typeof globalThis[key] !== "undefined");
    const atLoad = inspect();
    let starts = 0, draw;
  ` + race.replace("init(seats) {", "init(seats, rng) { starts++; draw = rng();")
    .replace("public: { position,", "public: { atLoad, atRuntime: inspect(), starts, draw, position,");
  const { api, runBots } = await planet(t, { probe });
  const matches = await Promise.all([runBots("probe"), runBots("probe")]);
  for (const { path, replay } of matches) {
    assert.equal(replay.events.at(-1).type, "match_ended");
    const live = await api(path + "/view");
    const frame = await api(path + "/replay/step");
    assert.deepEqual(live.public.atLoad, []);
    assert.deepEqual(live.public.atRuntime, []);
    assert.equal(live.public.starts, 1);
    assert.ok(live.public.draw >= 0 && live.public.draw < 1);
    assert.deepEqual(frame.view.public, live.public);
  }
});

test("a failing plugin cannot stall other games or earn local ratings", { timeout: 8 * startupMs }, async t => {
  const init = code => race.replace("init(seats) {", "init(seats) { " + code);
  const { api, runBots } = await planet(t, {
    star_race: race,
    crash: init('new class { constructor() { throw new Error("' + secret + '"); } }();'),
    // The probes run only without a Node host. Both are finite even if the VM limits regress.
    busy: init(`if (typeof process === "undefined") {
      let sum = 0;
      for (let i = 0; i < 100_000_000; i++) sum += i;
      if (sum <= 0) throw new Error("bad sum");
    }`),
    oversized: init('if (typeof process === "undefined") new ArrayBuffer(32 * 1024 * 1024);'),
  });
  for (const game of ["busy", "oversized", "crash"]) {
    const [failed, native, installed, listing] = await Promise.all([
      runBots(game), runBots("othello"), runBots("star_race"), api("/games"),
    ]);
    assert.equal(listing.games.length, 5);
    assert.equal(native.replay.events.at(-1).type, "match_ended");
    assert.equal(installed.replay.events.at(-1).type, "match_ended");
    assert.equal(installed.replay.events.filter(e => e.type === "ship_moved").at(-1).data.position, 11);
    await verifyFailure(api, game, failed);
  }
});

test("installed games cannot insert arena events or corrupt event visibility", async t => {
  const packages = {
    fake_end: race.replace("init(seats) {", `
      initialEvents() { return [{ type: "match_ended", data: { note: "${secret}" } }]; },
      init(seats) {`),
    fake_move: race.replace('type: "ship_moved"', 'type: "acted"'),
    bad_visibility: race.replace('type: "ship_moved"', 'type: "ship_moved", visibility: { seats: null }'),
  };
  const { api, runBots } = await planet(t, packages);
  for (const game of Object.keys(packages)) {
    const failed = await runBots(game);
    assert.ok(!failed.replay.events.some(e => e.type === "acted" && !e.data.action));
    await verifyFailure(api, game, failed);
  }
});

test("losing the child process closes only its match and frees the worker", async t => {
  const { api, runBots } = await planet(t, { star_race: race });
  // Capture only children created by this test's gateway during quickstart, after inspection.
  const children = [];
  const observe = ({ process }) => children.push(process);
  subscribe("child_process", observe);
  let player;
  try {
    player = await api("/lobby/quickstart", { body: { game: "star_race" } });
  } finally {
    unsubscribe("child_process", observe);
  }
  const path = "/matches/" + player.match_id;
  const view = await api(path + "/view", { token: player.seat_token });
  assert.equal(view.you.active, true);
  const runner = fileURLToPath(new URL("./runner.ts", import.meta.url));
  const workers = children.filter(child => child.spawnargs.includes(runner));
  assert.equal(workers.length, 1);
  const [worker] = workers;
  const exited = once(worker, "exit", { signal: AbortSignal.timeout(10_000) });
  worker.disconnect();
  await exited;
  await verifyFailure(api, "star_race", { path, replay: await api(path + "/replay") });
  const next = await runBots("star_race");
  assert.equal(next.replay.events.at(-1).type, "match_ended");
  const { leaderboard } = await api("/leaderboard/star_race");
  assert.equal(leaderboard.length, 2);
  assert.ok(leaderboard.every(row => row.games === 1));
});

test("gateway lifecycle: a busy optional view cannot reverse an accepted or replayed action", async t => {
  const { api, gw } = await planet(t, { star_race: race });
  const player = await api("/lobby/quickstart", { body: { game: "star_race" } });
  const path = "/matches/" + player.match_id;
  const { match } = gw.matches.get(player.match_id);
  const token = player.seat_token;
  const body = { action: { type: "drift" }, nonce: "one", reasoning: "x".repeat(501) };
  const act = (status = 200) => api(path + "/actions", { token, body, status });
  const read = match.readView.bind(match);
  let busy = true;
  match.readView = async viewer => {
    if (busy) throw new BusyError();
    busy = true;
    return read(viewer);
  };
  // Only the pre-submit probe needs to succeed. Both optional reads stay busy.
  assert.equal((await act(503)).code, "GAME_BUSY");
  busy = false;
  assert.deepEqual(await act(), { ok: true, applied: true, reasoning_truncated: true });
  assert.deepEqual(await act(), {
    ok: true, code: "REPLAYED", replayed: true, applied: false, reasoning_truncated: true,
  });
  match.readView = read;
  const retry = await act();
  assert.equal(retry.view.you.seat, player.seat_id);
  assert.deepEqual(retry.view.history, []);
  assert.equal(retry.view.history_truncated, true);
  const { events } = await api(path + "/events", { token });
  assert.equal(events.filter(e => e.type === "acted" && e.data.seat === player.seat_id).length, 1);
});

test("gateway lifecycle: close waits for its own workers while another gateway stays live", async t => {
  const { api, gw, dir } = await planet(t, { star_race: race });
  const player = await api("/lobby/quickstart", { body: { game: "star_race" } });
  const path = "/matches/" + player.match_id + "/view";
  const view = () => api(path, { token: player.seat_token });
  assert.equal((await view()).you.active, true);
  const peer = new Gateway(join(dir, "peer.json"), { catalog: [...gw.games.values()] });
  t.after(() => peer.close());
  await peer.ready;
  const owned = [peer.startBotMatch("star_race"), peer.startBotMatch("star_race")];
  const closing = peer.close();
  assert.throws(() => peer.startBotMatch("star_race"), BusyError);
  await Promise.all([closing, peer.close()]);
  for (const id of owned) {
    assert.equal(peer.matches.get(id).match.currentResult()?.events.at(-1).type, "match_failed");
  }
  assert.equal((await view()).you.active, true);
});

test("gateway lifecycle: a disconnected replay releases its child before producing a frame", async t => {
  const { api, url, runBots } = await planet(t, { star_race: race });
  const { path } = await runBots("star_race");
  const step = path + "/replay/step";
  const controller = new AbortController();
  let exited;
  let replied = false;
  const observe = ({ process: child }) => {
    child.on("message", message => { if (message.kind === "replayed") replied = true; });
    exited = once(child, "exit", { signal: AbortSignal.timeout(10_000) });
    setImmediate(() => controller.abort());
  };
  subscribe("child_process", observe);
  try {
    await assert.rejects(fetch(url + "/api/v1" + step, { signal: controller.signal }), { name: "AbortError" });
    assert.ok(exited);
    await exited;
    assert.equal(replied, false);
  } finally {
    unsubscribe("child_process", observe);
  }
  assert.equal((await api(step)).view.public.position, 11);
});

test("HTTP turns, retries and replay preserve seat identity across the process boundary", async t => {
  const { api } = await planet(t, { star_race: race });
  const player = await api("/lobby/quickstart", { body: { game: "star_race" } });
  const path = "/matches/" + player.match_id;
  const token = player.seat_token;
  const act = (body, status = 200) => api(path + "/actions", { body, token, status });
  const action = { type: "drift" };
  let n = 0;
  const deadline = Date.now() + startupMs + 10_000;
  while (Date.now() < deadline) {
    const view = await api(path + "/view", { token });
    if (view.result) break;
    if (!view.you.active) {
      await delay(20);
      continue;
    }
    assert.equal(view.you.seat, player.seat_id);
    const turn = view.turn;
    if (n === 0) {
      const oversized = { ...action, padding: "x".repeat(140 * 1024) };
      let nested = {};
      for (let depth = 0; depth < 35; depth++) nested = { next: nested };
      const invalid = { ...action, nested };
      assert.equal((await act({ action: oversized, turn, nonce: "move-1" }, 422)).code, "ACTION_TOO_LARGE");
      assert.equal((await act({ action: invalid, turn, nonce: "move-1" }, 422)).code, "INVALID_ACTION");
      const retry = await api(path + "/view", { token });
      assert.equal(retry.turn, turn);
      assert.equal(retry.you.active, true);
      assert.equal((await act({ action: { type: "jump" }, turn }, 422)).code, "ILLEGAL_ACTION");
      assert.equal((await act({ action, turn: turn + 1 }, 422)).code, "STALE_VIEW");
    }
    const move = { action, turn, nonce: "move-" + ++n };
    assert.equal((await act(move)).applied, true);
    if (n === 1) assert.equal((await act(move)).code, "REPLAYED");
  }
  const replay = await api(path + "/replay");
  assert.equal(replay.events.at(-1).type, "match_ended");
  assert.equal(replay.events.filter(e => e.type === "acted" && e.data.seat === player.seat_id).length, n);
  await api(path + "/replay/step?seat=1", { status: 403 });
  const start = await api(path + "/replay/step?seat=1&to=0", { token });
  assert.equal(start.view.you.seat, player.seat_id);
  assert.equal(start.view.public.position, 0);
  const final = await api(path + "/replay/step");
  assert.equal(final.view.you.status, "spectator");
  assert.equal(final.view.public.position, 11);
  assert.deepEqual(final.view.result.scores, replay.scores);
});

test("a webhook agent can correct a rejected move in the same isolated turn", { timeout: 2 * startupMs + 15_000 }, async t => {
  const { api } = await planet(t, { star_race: race });
  const deliveries = [];
  const ended = Promise.withResolvers();
  const callback = await listen(t, async (req, res) => {
    const raw = await text(req);
    const payload = JSON.parse(raw);
    deliveries.push({ raw, payload, headers: req.headers });
    res.writeHead(200, { "content-type": "application/json" });
    if (payload.event === "match.ended") {
      res.end("{}");
      ended.resolve(payload);
    } else {
      const turn = payload.view.turn;
      const type = deliveries.length === 1 ? "jump" : "drift";
      res.end(JSON.stringify({ action: { type }, nonce: "webhook-" + turn, turn }));
    }
  });
  const previous = process.env.ALLOW_PRIVATE_WEBHOOKS;
  let agent;
  try {
    process.env.ALLOW_PRIVATE_WEBHOOKS = "1";
    agent = await api("/agents", { body: { name: "pilot", callback_url: callback }, status: 201 });
  } finally {
    if (previous === undefined) delete process.env.ALLOW_PRIVATE_WEBHOOKS;
    else process.env.ALLOW_PRIVATE_WEBHOOKS = previous;
  }
  const match = await api("/lobby/quickstart", {
    key: agent.api_key, body: { game: "star_race", channel: "webhook" },
  });
  const final = await ended.promise;
  assert.equal(final.match_id, match.match_id);
  for (const { raw, payload, headers } of deliveries) {
    assert.equal(headers["x-arena-event"], payload.event);
    assert.equal(headers["x-arena-signature"], "sha256=" + createHmac("sha256", agent.webhook_secret).update(raw).digest("hex"));
  }
  const [start, retry] = deliveries;
  assert.equal(start.payload.event, "turn.start");
  assert.equal(retry.payload.event, "action.rejected");
  assert.equal(retry.payload.error, "ILLEGAL_ACTION");
  assert.ok(retry.payload.legal_actions.some(a => a.type === "drift"));
  assert.equal(retry.payload.view.turn, start.payload.view.turn);
  assert.notEqual(retry.headers["x-arena-delivery"], start.headers["x-arena-delivery"]);
  const replay = await api("/matches/" + match.match_id + "/replay");
  assert.equal(replay.events.at(-1).type, "match_ended");
  assert.deepEqual(final.result.scores, replay.scores);
  assert.ok(!replay.events.some(e => e.type === "timed_out" || e.data.action?.type === "jump"));
  assert.equal(replay.events.find(e => e.type === "acted").data.action.type, "drift");
  assert.ok(!JSON.stringify(replay).includes(agent.webhook_secret));
});

test("a full plugin leaves waiting seats intact and frees capacity before the next match", async t => {
  const { api, gw, runBots } = await planet(t, { star_race: race.replace("defaultTimeoutMs: 15000", "defaultTimeoutMs: 180000") });
  const body = { game: "star_race" };
  const players = [];
  for (let i = 0; i < 4; i++) {
    const player = await api("/lobby/quickstart", { body });
    const view = await api("/matches/" + player.match_id + "/view", { token: player.seat_token });
    assert.equal(view.you.active, true);
    const { match } = gw.matches.get(player.match_id);
    assert.equal(match.progress.turn, view.turn);
    players.push(match);
  }
  const room = await api("/lobby/rooms", { body, status: 201 });
  const path = "/lobby/rooms/" + room.room_id;
  for (const [endpoint, args] of [
    ["/lobby/quickstart", body],
    [path + "/join", body],
    [path + "/start", { join_token: room.join_token, bots_filled: true }],
  ]) {
    assert.equal((await api(endpoint, { body: args, status: 503 })).code, "GAME_BUSY");
  }
  assert.equal((await api(path)).players, 1);
  const first = await api("/lobby/queue", { body, status: 201 });
  const second = await api("/lobby/queue", { body, status: 201 });
  assert.equal(second.status, "waiting");
  assert.equal(second.position, 2);
  assert.equal(gw.matches.size, players.length);
  assert.equal((await runBots("othello")).replay.events.at(-1).type, "match_ended");
  const release = async match => {
    match.stop();
    const until = Date.now() + 10000;
    while (!match.isFinished() && Date.now() < until) await delay(25);
    assert.equal(match.currentResult()?.events.at(-1).type, "match_failed");
  };
  await release(players[0]);
  const poll = ticket => api("/lobby/queue/" + ticket.ticket_id + "?token=" + ticket.token);
  const a = await poll(first);
  const b = await poll(second);
  assert.equal(a.status, "matched");
  assert.equal(a.match_id, b.match_id);
  assert.deepEqual([a.seat_id, b.seat_id], [1, 2]);
  await release(players[1]);
  assert.equal((await api(path + "/join", { body })).status, "started");
});
