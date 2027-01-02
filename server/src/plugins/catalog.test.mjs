import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { loadCatalog } from "./catalog.ts";
import { isInstalled } from "./isolated.ts";
import { houseBotsFor } from "../bots/registry.ts";
import { createOthello } from "../games/othello.ts";
import { PortableClient } from "../sdk/portable.ts";
import { Gateway } from "../gateway/http.ts";

const race = { id: "star_race", module: "./race.mjs", version: "1.0.0" };
const source = await readFile(new URL("../../examples/star-race.mjs", import.meta.url), "utf8");
async function files(t) {
  const dir = await mkdtemp(join(tmpdir(), "stardust-catalog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const catalog = join(dir, "list.json");
  const module = join(dir, "race.mjs");
  await writeFile(module, source);
  return {
    dir, module, state: join(dir, "state.json"),
    async load(games) {
      await writeFile(catalog, JSON.stringify({ games }));
      return loadCatalog(catalog);
    },
  };
}

const shippedIds = ["gomoku", "dilemma", "auction"];

test("the compatibility catalog has the original order, bots and local leaderboards", async () => {
  const catalog = await loadCatalog();
  assert.deepEqual(catalog.map(p => p.game.meta.id), [
    "liars_dice", "othello", "werewolf_lite", "holdem_lite", "dilemma", "undercover", "auction",
    "turtle_soup", "gomoku", "jungle_chess", "twenty_four", "blackjack", "idiom_chain", "feihualing", "banqi",
  ]);
  for (const p of catalog) {
    assert.equal(p.records, "ranked");
    if (shippedIds.includes(p.game.meta.id)) {
      assert.equal(p.source, "installed");
      assert.ok(isInstalled(p.game));
      const [versioned, digest] = p.rulesId.split(":");
      assert.equal(versioned, `${p.game.meta.id}@${p.version}`);
      assert.match(digest, /^[0-9a-f]{64}$/);
    } else {
      assert.equal(p.rulesId, p.game.meta.id);
    }
    assert.equal(typeof p.createBot(0).act, "function");
  }
  assert.throws(() => houseBotsFor("unknown", 1), /No house bot/);
});

for (const id of shippedIds) {
  test(`${id} uses the same isolated package by ID and by file, with station-local settings`, async t => {
    const f = await files(t);
    const [shipped] = await f.load([{ id, records: "replay" }]);
    const dir = new URL(`../../games/${id}/`, import.meta.url);
    const report = JSON.parse(await readFile(new URL("verification.json", dir), "utf8"));
    const [standalone] = await loadCatalog(fileURLToPath(new URL("games.json", dir)));
    assert.equal(shipped.rulesId, report.rules_id);
    assert.equal(standalone.rulesId, shipped.rulesId);
    assert.equal(shipped.records, "replay");
    assert.equal(standalone.records, "session");
    assert.ok(isInstalled(shipped.game) && isInstalled(standalone.game));
    const gw = new Gateway(f.state, { catalog: [shipped] });
    t.after(() => gw.close());
    await gw.ready;
    const rm = await settled(gw, gw.startBotMatch(id));
    assert.equal(rm.result.events.at(-1).type, "match_ended");
    assert.ok(!rm.result.events.some(e => e.type === "timed_out"));
    assert.ok(rm.result.events.some(e => e.type === "game_won"));
    assert.equal(rm.ratings, null);
  });
}

test("a bad list cannot silently expand the catalog or override a native game", async t => {
  const f = await files(t);
  for (const [games, error] of [
    [null, /games array/], [[{}], /invalid game id/], [[{ id: "missing" }], /unknown built-in/],
    [[race, race], /duplicate/], [[{ ...race, id: "othello" }], /reserved/],
    [[{ id: "othello", records: "ledger" }], /invalid records/],
    [[{ id: "othello", cost: 1 }], /unknown option/], [[{ ...race, version: "2.0.0" }], /version mismatch/],
    [[{ ...race, id: "other" }], /does not match/], [[{ ...race, module: "https://example.invalid/g.mjs" }], /relative/],
    [[{ ...race, module: "./../race.mjs" }], /relative/], [[{ ...race, module: "/race.mjs" }], /relative/],
  ]) await assert.rejects(f.load(games), error);
  const empty = new Gateway(f.state, { catalog: [] });
  await empty.ready;
  assert.throws(() => empty.registerGame(createOthello()), /configured catalog/);
  const gw = new Gateway(f.state);
  const original = createOthello();
  assert.throws(() => gw.registerGame({ ...original }), /Reserved witness/);
  gw.registerGame(original);
  assert.throws(() => gw.registerGame(original), /Duplicate/);
  await gw.ready;
});

test("reject escaped symlinks and invalid or unpinned code, validate hooks before serving", async t => {
  const f = await files(t);
  const outside = await files(t);
  await symlink(outside.module, join(f.dir, "linked.mjs"));
  await assert.rejects(f.load([{ ...race, module: "./linked.mjs" }]), /outside/);
  const sha256 = createHash("sha256").update(source).digest("hex");
  await f.load([{ ...race, sha256 }]);
  await writeFile(f.module, 'throw new Error("must not be executed");');
  await assert.rejects(f.load([{ ...race, sha256 }]), /sha256 mismatch/);
  await writeFile(f.module, 'import "./linked.mjs";');
  await assert.rejects(f.load([race]), /standalone/);
  await writeFile(f.module, source.replace("apiVersion: 1", "apiVersion: 3"));
  await assert.rejects(f.load([race]), /apiVersion/);
  await writeFile(f.module, source.replace("minSeats: 2", "minSeats: 5"));
  await assert.rejects(f.load([race]), /invalid seats/);
  await writeFile(f.module, source.replace("timeoutAction:", "oldTimeoutAction:"));
  await assert.rejects(f.load([race]), /missing timeoutAction/);
});

async function withGateway(f, games, check) {
  const catalog = typeof games === "string" ? await loadCatalog(games) : await f.load(games);
  const gw = new Gateway(f.state, { catalog });
  await gw.ready;
  const server = createServer((req, res) => gw.handle(req, res).catch(e => gw.failErr(res, e)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const api = async (path, status = 200, body, headers) => {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/v1" + path, {
      method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined, headers,
      signal: AbortSignal.timeout(20000),
    });
    const json = await response.json();
    assert.equal(response.status, status, path + " " + JSON.stringify(json).slice(0, 300));
    return json;
  };
  try {
    await check(gw, api);
    await gw.persistState();
  } finally {
    await gw.close();
    await new Promise(resolve => server.close(resolve));
  }
}

async function settled(gw, id) {
  const rm = gw.matches.get(id);
  const until = Date.now() + 25000;
  while (!rm.result && Date.now() < until) await delay(10);
  assert.ok(rm.result, "match did not settle");
  return rm;
}

async function finish(gw, exhibition = false) {
  const id = gw.startBotMatch(race.id, exhibition);
  const rm = await settled(gw, id);
  assert.ok(rm.result?.events.some(e => e.type === "ship_moved"));
  return id;
}

test("replay-only, warmup and ephemeral traffic respect the bounded local history", async t => {
  const f = await files(t);
  let id;
  await withGateway(f, [{ ...race, records: "replay" }], async (gw, api) => {
    id = await finish(gw);
    const demo = await finish(gw, true);
    assert.equal((await api("/matches/" + demo + "/replay")).records, "session");
    // Model a full in-memory window without replaying hundreds of identical matches.
    const rm = gw.matches.get(demo);
    for (let i = 0; i < 600; i++) {
      const key = "demo" + i;
      gw.matches.set(key, { ...rm, match: { id: key, isFinished: () => true } });
    }
    gw.pruneStaleMatches();
    assert.equal(gw.matches.size, 400);
  });
  const snapshot = JSON.parse(await readFile(f.state, "utf8"));
  assert.deepEqual(snapshot.ratings, {});
  assert.deepEqual(snapshot.known_ids, [id]);
  assert.deepEqual(snapshot.matches.map(m => m.match_id), [id]);
  await withGateway(f, [], async (_, api) => {
    assert.equal((await api("/matches/" + id + "/replay")).finished, true);
    assert.equal((await api("/matches/" + id + "/replay/step", 410)).code, "REPLAY_UNAVAILABLE");
  });
});

test("changing an installed game's bytes cannot mix ranks or reinterpret old moves", async t => {
  const f = await files(t);
  const games = [{ ...race, records: "ranked" }];
  let id, revision;
  await withGateway(f, games, async (gw, api) => {
    id = await finish(gw);
    await finish(gw, true);
    revision = (await api("/games")).games[0].rules_id;
    const scores = (await api("/leaderboard/star_race")).leaderboard;
    assert.equal(scores.length, 2);
    assert.ok(scores.every(x => x.games === 1));
  });
  await writeFile(f.module, source.replace("const finish = 11;", "const finish = 15;").replace("领航员-", "新版-"));
  await withGateway(f, games, async (gw, api) => {
    await finish(gw, true);
    const rows = (await api("/matches")).matches;
    assert.deepEqual(rows.find(m => m.match_id === id).seats, ["领航员-1", "领航员-2"]);
    assert.deepEqual((await api("/matches/" + id + "/replay")).seat_names, { 1: "领航员-1", 2: "领航员-2" });
    await api("/matches/" + id + "/guess", 410);
    assert.notEqual((await api("/games")).games[0].rules_id, revision);
    assert.deepEqual((await api("/leaderboard/star_race")).leaderboard, []);
    assert.equal((await api("/matches/" + id + "/replay")).rules_id, revision);
    await api("/matches/" + id + "/replay/step", 410);
    for (const path of ["queue", "rooms", "quickstart"]) {
      const err = await api("/lobby/" + path, 409, { game: race.id, rules_id: revision });
      assert.equal(err.code, "GAME_TERMS_CHANGED");
    }
    const room = await api("/lobby/rooms", 201, { game: race.id });
    const announced = (await api("/lobby/rooms")).rooms[0];
    assert.equal(announced.records, "ranked");
    assert.equal(announced.rules_id, room.rules_id);
    await api("/lobby/rooms/" + room.room_id + "/join", 409, { records: "session" });
  });
  await writeFile(f.module, source);
  await withGateway(f, games, async (_, api) => {
    // No new match should be needed to correct the newer warmup's bot names.
    const rows = (await api("/leaderboard/star_race")).leaderboard;
    assert.deepEqual(Object.fromEntries(rows.map(r => [r.agent, r.name])), {
      "house:star_race:1": "领航员-1", "house:star_race:2": "领航员-2",
    });
    assert.equal((await api("/agents/house:star_race:1")).name, "领航员-1");
    const frame = await api("/matches/" + id + "/replay/step");
    assert.equal(frame.view.public.position, 11);
  });
});

test("restored views agree with the final replay and filter history by seat", async t => {
  const f = await files(t);
  const games = [{ ...race, records: "ranked" }];
  await writeFile(f.module, source.replace("const finish = 11;", "const finish = 1;")
    .replace("events: [{ type:", `events: [
      { type: "pilot_note", visibility: { seats: [1] }, data: {} },
      { type: "bot_note", visibility: { seats: [2] }, data: {} },
      { type:`));
  let player;
  await withGateway(f, games, async (gw, api) => {
    player = await api("/lobby/quickstart", 200, { game: race.id, name: "旅人" });
    await api("/matches/" + player.match_id + "/actions", 200, { action: { type: "drift" } },
      { "x-seat-token": player.seat_token });
    await settled(gw, player.match_id);
  });
  await withGateway(f, games, async (_, api) => {
    const path = "/matches/" + player.match_id;
    const bearer = { authorization: "Bearer " + player.api_key };
    await api(path + "/view", 401, undefined, { "x-seat-token": player.seat_token });
    const seat = await api(path + "/view", 200, undefined, bearer);
    const spectator = await api(path + "/view");
    const replay = await api(path + "/replay");
    assert.equal(seat.restored, true);
    assert.equal(seat.you.status, "finished");
    assert.equal(seat.you.active, false);
    assert.equal(spectator.you.status, "spectator");
    assert.deepEqual(seat.result.winners, [1]);
    assert.deepEqual(seat.result, replay.result);
    assert.deepEqual(spectator.result, replay.result);
    assert.deepEqual(spectator.history, replay.events);
    assert.deepEqual((await api(path + "/view?slim=1", 200, undefined, bearer)).history, []);
    assert.ok(!spectator.history.some(e => e.type.endsWith("_note")));
    assert.deepEqual(seat.history.filter(e => e.type.endsWith("_note")).map(e => e.type), ["pilot_note"]);
    const rows = (await api("/leaderboard/star_race")).leaderboard;
    assert.equal(rows.find(r => r.agent === player.agent_id).name, "旅人");
  });
});

test("prism_signal keeps marks private and preserves distinct losing ranks after delisting", async t => {
  const f = await files(t);
  const manifest = fileURLToPath(new URL("../../examples/prism-planet.json", import.meta.url));
  let path, result;
  await withGateway(f, manifest, async (gw, api) => {
    const host = await api("/lobby/rooms", 201, { game: "prism_signal", seats: 3, timeout_ms: 90000 });
    const room = "/lobby/rooms/" + host.room_id;
    const players = [host, await api(room + "/join", 200, {}), await api(room + "/join", 200, {})];
    const seats = await Promise.all(players.map(p => api(room, 200, undefined, { "x-room-token": p.join_token })));
    const tokens = seats.map(p => ({ "x-seat-token": p.seat_token }));
    path = "/matches/" + seats[0].match_id;
    // Seat 3 collects alone four times, seat 1 once. The ranking is independent of the draw.
    const moves = [
      ["mark_red", "mark_blue", "mark_gold"],
      ...Array(4).fill(["pick_red", "pick_red", "pick_gold"]),
      ["pick_red", "pick_blue", "pick_blue"],
    ];
    let turn;
    for (const actions of moves) {
      const until = Date.now() + 10000;
      for (;;) {
        const view = await api(path + "/view", 200, undefined, tokens[0]);
        if (view.you.active && view.turn !== turn) { turn = view.turn; break; }
        assert.ok(Date.now() < until, "next turn did not start");
        await delay(10);
      }
      for (const [i, type] of actions.entries()) {
        await api(path + "/actions", 200, { turn, action: { type } }, tokens[i]);
      }
    }
    await settled(gw, seats[0].match_id);
    const replay = await api(path + "/replay");
    assert.ok(!replay.events.some(e => e.type === "acted"));
    const first = replay.events.find(e => e.type === "light_collected");
    const step = path + "/replay/step?to=" + first.seq;
    const observer = (await api(step)).view;
    assert.deepEqual(observer.private, {});
    assert.ok(!("signals" in observer.public || "bonus" in observer.public || "totals" in observer.public));
    const third = (await api(step + "&seat=3", 200, undefined, tokens[2])).view;
    assert.deepEqual(third.private, { signal: "金", bonus: 2 });
    assert.deepEqual(third.public, observer.public);
    result = replay.result;
    assert.deepEqual(result.scores, { 1: 0, 2: 0, 3: 1 });
    assert.deepEqual(result.placements.map(p => [p.seat, p.rank]), [[3, 1], [1, 2], [2, 3]]);
  });
  await withGateway(f, [], async (_, api) => {
    assert.deepEqual((await api(path + "/view")).result, result);
    assert.deepEqual((await api(path + "/replay")).result, result);
  });
  const snapshot = JSON.parse(await readFile(f.state, "utf8"));
  delete snapshot.matches[0].placements; // older gateways saved only the win/loss scores
  await writeFile(f.state, JSON.stringify(snapshot));
  await withGateway(f, [], async (_, api) => {
    const legacy = (await api(path + "/replay")).result;
    assert.deepEqual(legacy.scores, result.scores);
    assert.deepEqual(legacy.placements.map(p => p.rank), [1, 2, 2]);
  });
});

test("an explicit catalog controls acceptance of portable Othello receipts", async t => {
  const f = await files(t);
  for (const games of [[], [{ id: "othello" }], [{ id: "othello", records: "replay" }]]) {
    const listed = games[0]?.records === "replay";
    await withGateway(f, games, async (_, api) => {
      const pin = await api("/network/node");
      assert.equal(pin.rules.length, listed ? 1 : 0);
      const client = new PortableClient(pin.origin, pin.issuer);
      const user = await client.login(generateKeyPairSync("ed25519").privateKey, "guest");
      await assert.rejects(client.importReceipt(user.session_token, {}),
        e => e.code === (listed ? "INVALID_RECEIPT" : "UNSUPPORTED_RULES"));
    });
  }
});

test("the example planet loads pinned third-party bytes alongside one built-in", async () => {
  const list = await loadCatalog(fileURLToPath(new URL("../../examples/planet.json", import.meta.url)));
  assert.deepEqual(list.map(p => [p.game.meta.id, p.source, p.records]), [
    ["star_race", "installed", "session"], ["othello", "builtin", "replay"],
  ]);
});

test("an interrupted game remains interrupted after repeated restarts and delisting", async t => {
  const f = await files(t);
  const interrupted = {
    match_id: "m_interrupted", game: race.id, rules_id: "old", records: "replay", aborted: true,
    seats: { 1: "a", 2: "b" }, started_at: 1, headline: "已中止", events: [], scores: null,
  };
  await writeFile(f.state, JSON.stringify({ matches: [interrupted] }));
  for (const games of [[race], [], [race]]) {
    await withGateway(f, games, async (_, api) => {
      assert.equal((await api("/matches")).matches[0].aborted, true);
      const view = await api("/matches/m_interrupted/view?slim=1");
      assert.equal(view.restored, true);
      assert.equal(view.public.aborted, true);
      assert.equal(view.result, null);
      const replay = await api("/matches/m_interrupted/replay");
      assert.equal(replay.aborted, true);
      assert.equal(replay.result, null);
      assert.equal(replay.scores, null);
    });
  }
});

test("private plugin events cannot become spectator headlines, guesses or replay summaries", async t => {
  const f = await files(t);
  await writeFile(f.module, source.replace("  apiVersion: 1,", `
    factions: { role: "pilot", label: "身份", headlines: { pilot: "hidden winner" } },
    apiVersion: 1,`).replace("events: [{ type:", `events: [
      { type: "game_won", visibility: { seats: [1] }, data: { roles: { 1: "pilot" }, winner: "pilot" } },
      { type: "game_ended", visibility: { seats: [1] }, data: { reason: "hidden reason", hands_played: 12 } },
      { type:`));
  await withGateway(f, [race], async (gw, api) => {
    const path = "/matches/" + await finish(gw);
    assert.equal((await api("/matches")).matches[0].headline, "已结束");
    assert.deepEqual((await api(path + "/guess")).targets, []);
    const replay = await api(path + "/replay");
    assert.equal(replay.reason, null);
    assert.equal(replay.hands_played, null);
    assert.ok(!replay.events.some(e => e.type === "game_won"));
  });
});

test("a failed ranked plugin never credits the local board or runs again for a replay", async t => {
  const f = await files(t);
  await writeFile(f.module, source.replace("init(seats) {", 'init(seats) { throw new Error("private example");'));
  await withGateway(f, [{ ...race, records: "ranked" }], async (gw, api) => {
    const id = gw.startBotMatch(race.id);
    await settled(gw, id);
    const path = "/matches/" + id;
    const replay = await api(path + "/replay");
    assert.equal(replay.events.at(-1).type, "match_failed");
    assert.doesNotMatch(JSON.stringify(replay), /private example/);
    assert.equal(replay.finished, true);
    assert.equal(replay.ratings, null);
    assert.deepEqual((await api("/leaderboard/star_race")).leaderboard, []);
    await api(path + "/replay/step", 410);
  });
});

test("station labels do not fork a game's rules and accept only display text", async t => {
  const f = await files(t);
  const display = { summary: "两人轮流驾驶", fields: { position: "进度" }, phases: { flight: "航行" } };
  const [original] = await f.load([race]);
  await withGateway(f, [{ ...race, display }], async (_, api) => {
    const [g] = (await api("/games")).games;
    assert.equal(g.rules_id, original.rulesId);
    assert.deepEqual(g.display, display);
  });
  for (const bad of [{ html: "markup" }, { fields: ["进度"] }, { phases: { flight: {} } }, { summary: 1 }]) {
    await assert.rejects(f.load([{ ...race, display: bad }]), /Game catalog/);
  }
});
