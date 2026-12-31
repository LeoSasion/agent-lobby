import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadCatalog } from "./catalog.ts";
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

test("the compatibility catalog has the original order, bots and local leaderboards", async () => {
  const catalog = await loadCatalog();
  assert.deepEqual(catalog.map(p => p.game.meta.id), [
    "liars_dice", "othello", "werewolf_lite", "holdem_lite", "dilemma", "undercover", "auction",
    "turtle_soup", "gomoku", "jungle_chess", "twenty_four", "blackjack", "idiom_chain", "feihualing", "banqi",
  ]);
  for (const p of catalog) {
    assert.equal(p.records, "ranked");
    assert.equal(p.rulesId, p.game.meta.id);
    assert.equal(typeof p.createBot(0).act, "function");
  }
  assert.throws(() => houseBotsFor("unknown", 1), /No house bot/);
});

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
  const catalog = await f.load(games);
  const gw = new Gateway(f.state, { catalog });
  await gw.ready;
  const server = createServer((req, res) => gw.handle(req, res).catch(e => gw.failErr(res, e)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const api = async (path, status = 200, body) => {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/v1" + path, {
      method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    const json = await response.json();
    assert.equal(response.status, status, path + " " + JSON.stringify(json).slice(0, 300));
    return json;
  };
  try {
    await check(gw, api);
    await gw.persistState();
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function finish(gw, exhibition = false) {
  const id = gw.startBotMatch(race.id, exhibition);
  const rm = gw.matches.get(id);
  for (let i = 0; i < 100 && !rm.result; i++) await new Promise(resolve => setImmediate(resolve));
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
  await writeFile(f.module, source.replace("const finish = 11;", "const finish = 15;"));
  await withGateway(f, games, async (_, api) => {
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
    assert.equal((await api("/leaderboard/star_race")).leaderboard.length, 2);
    const frame = await api("/matches/" + id + "/replay/step");
    assert.equal(frame.view.public.position, 11);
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
