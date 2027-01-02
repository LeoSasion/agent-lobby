import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { discoverRooms, discoverSignedRooms } from "../network/room-directory.mjs";

const serverDir = fileURLToPath(new URL("../../", import.meta.url));
const race = { id: "star_race", version: "1.0.0", module: "./star-race.mjs" };

// Exercise the shipped entry point with an actual catalog outside the repository.
async function planet(games, run) {
  const dir = await mkdtemp(join(tmpdir(), "arena-planet-"));
  const catalog = join(dir, "games.json");
  const data = join(dir, "state.json");
  try {
    await copyFile(join(serverDir, "examples/star-race.mjs"), join(dir, "star-race.mjs"));
    const manual = (await readFile(join(dir, "star-race.mjs"), "utf8")).replace("export default {", "const plugin = {");
    await writeFile(join(dir, "manual.mjs"), manual + "\ndelete plugin.createBot; export default plugin;");
    await writeFile(catalog, JSON.stringify({ games }));
    const child = spawn(process.execPath, ["--experimental-strip-types", "src/server.ts"], {
      cwd: serverDir,
      env: { ...process.env, PORT: "0", ARENA_GAME_CATALOG: catalog, ARENA_DATA_FILE: data,
        ARENA_ORIGIN: undefined, ARENA_TRUSTED_ISSUERS: undefined },
    });
    const closed = once(child, "close");
    let log = "";
    let completed = false;
    child.stderr.on("data", chunk => { log += chunk; });
    try {
      const port = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Server startup timed out\n" + log)), 30000);
        child.stdout.on("data", chunk => {
          log += chunk;
          const address = log.match(/http:\/\/localhost:(\d+)\b/);
          if (address) {
            clearTimeout(timer);
            resolve(Number(address[1]));
          }
        });
        closed.then(() => {
          clearTimeout(timer);
          reject(new Error("Server exited during startup\n" + log));
        }, reject);
      });
      assert.ok(port > 0, log);
      const api = async (path, body, status = 200, headers = {}) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
          method: body ? "POST" : "GET",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20000),
        });
        const json = await response.json();
        assert.equal(response.status, status, path + " " + JSON.stringify(json));
        return json;
      };
      await run(api, `http://127.0.0.1:${port}`);
      completed = true;
    } finally {
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      const [code] = await closed.finally(() => clearTimeout(timer));
      if (completed) assert.equal(code, 0, log); // Preserve the original startup or test failure.
    }
    return JSON.parse(await readFile(data, "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function playRace(api, players) {
  const path = "/matches/" + players[0].match_id;
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    for (const player of players) {
      const headers = { "x-seat-token": player.seat_token };
      const view = await api(path + "/view", undefined, 200, headers);
      if (view.result) {
        const replay = await api(path + "/replay");
        assert.equal(replay.finished, true);
        assert.deepEqual(replay.scores, view.result.scores);
        assert.equal(replay.events.filter(e => e.type === "ship_moved").at(-1)?.data.position, 11);
        assert.equal(replay.ratings, null);
        return;
      }
      if (!view.you.active) continue;
      const move = await api(path + "/actions", { action: { type: "drift" }, turn: view.turn }, 200, headers);
      assert.equal(move.applied, true);
    }
    await delay(10);
  }
  assert.fail("star_race did not finish in time");
}

test("an empty planet advertises no games, opens no rooms and signs no Othello games", async () => {
  await planet([], async api => {
    assert.deepEqual((await api("")).games, []);
    assert.deepEqual((await api("/games")).games, []);
    assert.deepEqual((await api("/matches")).matches, []);
    assert.deepEqual((await api("/network/node")).rules, []);
    for (const endpoint of ["quickstart", "rooms", "queue"]) {
      await api("/lobby/" + endpoint, { game: "othello" }, 404);
    }
  });
});

test("a planet can list an installed game, play it and leave no match history on disk", async () => {
  const snapshot = await planet([{ id: "othello" }, race], async api => {
    const { games } = await api("/games");
    assert.deepEqual(games.map(g => g.id), ["othello", "star_race"]);
    assert.equal(games[0].source, "builtin");
    assert.equal(games[1].source, "installed");
    assert.equal(games[1].author, "灯塔星 · 晚灯");
    assert.equal(games[1].version, race.version);
    assert.equal(games[1].house_bots, true);
    assert.equal(games[1].records, "session");
    assert.deepEqual((await api("/matches")).matches, []);
    await api("/lobby/quickstart", { game: "liars_dice" }, 404);
    const player = await api("/lobby/quickstart", { game: race.id });
    await playRace(api, [player]);
    assert.deepEqual((await api("/leaderboard/star_race")).leaderboard, []);
  });
  assert.deepEqual(snapshot.matches, []);
  assert.deepEqual(snapshot.known_ids, []);
  assert.deepEqual(snapshot.ratings, {});
});

test("an installed game without a bot refuses bot fill but accepts two players", async () => {
  await planet([{ ...race, module: "./manual.mjs" }], async api => {
    assert.equal((await api("/games")).games[0].house_bots, false);
    await api("/lobby/quickstart", { game: race.id }, 409);
    const host = await api("/lobby/rooms", { game: race.id, name: "host" }, 201);
    const path = "/lobby/rooms/" + host.room_id;
    await api(path + "/start", { join_token: host.join_token, bots_filled: true }, 409);
    const guest = await api(path + "/join", { name: "guest" });
    assert.equal(guest.status, "started");
    const players = await Promise.all([host, guest].map(p =>
      api(path, undefined, 200, { "x-room-token": p.join_token })));
    assert.equal(players[0].match_id, players[1].match_id);
    await playRace(api, players);
  });
});

test("two live planets publish independent terms for the same rule package", async () => {
  let archived;
  const temporary = await planet([race], async (a, originA) => {
    archived = await planet([{ ...race, records: "replay" }, { id: "othello" }], async (b, originB) => {
      const { rules_id } = (await a("/games")).games[0];
      assert.equal((await b("/games")).games[0].rules_id, rules_id);
      await a("/lobby/rooms", { game: "othello" }, 404);
      for (const api of [a, b]) await api("/lobby/rooms", { game: race.id, rules_id }, 201);
      const pins = await Promise.all([a("/network/node"), b("/network/node")]);
      for (const { rooms } of [
        await discoverRooms([originA, originB]),
        await discoverSignedRooms(pins),
      ]) {
        assert.deepEqual(rooms.map(r => [r.origin, r.game, r.rules_id, r.records]), [
          [originA, race.id, rules_id, "session"], [originB, race.id, rules_id, "replay"],
        ]);
        assert.ok(rooms.every(r => !("module" in r) && !("join_token" in r)));
      }
      // A client carrying A's preference cannot silently enter B's archived match.
      const terms = { game: race.id, rules_id, records: "session" };
      assert.equal((await b("/lobby/quickstart", terms, 409)).code, "GAME_TERMS_CHANGED");
      const [p, q] = await Promise.all([
        a("/lobby/quickstart", terms), b("/lobby/quickstart", { ...terms, records: "replay" }),
      ]);
      await Promise.all([playRace(a, [p]), playRace(b, [q])]);
    });
  });
  assert.deepEqual(temporary.matches, []);
  assert.equal(archived.matches.length, 1);
  assert.equal(archived.matches[0].records, "replay");
  assert.deepEqual(archived.ratings, {});
});

test("dilemma confirms a pending move only to its author, then reveals each pair together", async () => {
  await planet([{ id: "dilemma", records: "replay" }], async api => {
    const host = await api("/lobby/rooms", { game: "dilemma", name: "host" }, 201);
    const room = "/lobby/rooms/" + host.room_id;
    const guest = await api(room + "/join", { name: "guest" });
    const players = await Promise.all([host, guest].map(p =>
      api(room, undefined, 200, { "x-room-token": p.join_token })));
    const path = "/matches/" + players[0].match_id;
    const headers = players.map(p => ({ "x-seat-token": p.seat_token }));
    const view = i => api(path + "/view", undefined, 200, headers[i]);
    const move = (i, choice, turn) => api(path + "/actions", { action: { type: "move", choice }, turn }, 200, headers[i]);
    const history = [];
    for (let i = 0; i < 10; i++) {
      const first = i % 2, second = 1 - first;
      const before = await view(first);
      if (i === 1) {
        const stale = await api(path + "/actions", { turn: before.turn - 1,
          action: { type: "move", choice: "betray" } }, 422, headers[first]);
        assert.equal(stale.code, "STALE_VIEW");
      }
      assert.equal(before.private.my_choice_this_round, null);
      assert.equal(before.you.active, true);
      const pair = [i % 2 ? "betray" : "cooperate", i % 4 < 2 ? "cooperate" : "betray"];
      const a = pair[first], b = pair[second];
      await move(first, a, before.turn);
      const [author, opponent, spectator] = await Promise.all([view(first), view(second), view()]);
      assert.equal(author.you.submitted, true);
      assert.deepEqual(author.private, { my_choice_this_round: a });
      assert.deepEqual(opponent.private, { my_choice_this_round: null });
      assert.deepEqual(spectator.private, {});
      for (const v of [author, opponent, spectator]) {
        assert.deepEqual(v.public, { ...before.public, submitted_seats: [author.you.seat] });
      }
      assert.equal(spectator.history.some(e => e.type === "acted"), false);
      await move(second, b, opponent.turn);
      history.push({ [author.you.seat]: a, [opponent.you.seat]: b });
      assert.deepEqual((await view()).public.history.map(h => h.choices), history);
    }
    const replay = await api(path + "/replay");
    assert.equal(replay.finished, true);
    assert.equal(replay.events.some(e => e.type === "acted"), false);
    const rounds = replay.events.filter(e => e.type === "round_resolved");
    assert.deepEqual(rounds.map(e => e.data.choices), history);
    assert.deepEqual(rounds.slice(0, 4).map(e => e.data.pattern), ["CC", "DC", "CD", "DD"]);
    const { view: next } = await api(path + "/replay/step?to=" + rounds[0].seq);
    assert.equal(next.round, 2);
    assert.deepEqual(next.public.submitted_seats, []);
  });
});

test("auction seals bids until settlement and skips seats with no buying power", async () => {
  await planet([{ id: "auction", records: "replay" }], async api => {
    const host = await api("/lobby/rooms", { game: "auction", name: "host", seats: 3 }, 201);
    const room = "/lobby/rooms/" + host.room_id;
    const guests = [await api(room + "/join", { name: "B" }), await api(room + "/join", { name: "C" })];
    const players = await Promise.all([host, ...guests].map(p =>
      api(room, undefined, 200, { "x-room-token": p.join_token })));
    const path = "/matches/" + players[0].match_id;
    const headers = players.map(p => ({ "x-seat-token": p.seat_token }));
    const view = seat => api(path + "/view", undefined, 200, headers[seat - 1]);
    const submit = (seat, turn, amount) => api(path + "/actions", {
      turn, action: amount === 0 ? { type: "pass" } : { type: "bid", amount },
    }, 200, headers[seat - 1]);
    const start = await view(2);
    const { turn } = start;
    await submit(2, turn, 100);
    await submit(3, turn, 0);
    const [last, bidder, passer, spectator] = await Promise.all([view(1), view(2), view(3), view()]);
    assert.equal(bidder.private.my_bid_this_round, 100);
    assert.equal(passer.private.my_bid_this_round, 0);
    assert.equal(last.private.my_bid_this_round, null);
    assert.deepEqual(spectator.private, {});
    for (const v of [last, bidder, passer, spectator]) {
      assert.deepEqual(v.public, { ...start.public, submitted_seats: [2, 3] });
      assert.equal(v.history[0].type, "match_started");
      assert.ok(!("seed" in v.history[0].data));
      assert.ok(!v.history.some(e => e.type === "acted"));
    }
    for (const route of ["/events", "/replay", "/replay/step"]) {
      const { events } = await api(path + route);
      assert.ok(!("seed" in events[0].data));
      assert.ok(!events.some(e => e.type === "acted" || e.type === "round_resolved"));
    }
    await submit(1, turn, 100);
    const next = await view(1);
    assert.equal(next.you.active, false);
    assert.deepEqual(next.legal_actions, []);
    const [lot] = next.public.history;
    assert.equal(lot.winner, 1); // Equal bids, lower seat wins even when submitted last.
    assert.deepEqual(lot.estimates, { 1: last.private.my_estimate, 2: bidder.private.my_estimate, 3: passer.private.my_estimate });
    assert.deepEqual(lot.bids, { 1: 100, 2: 100, 3: 0 });
    assert.equal((await view(2)).private.my_bid_this_round, null);
    await submit(2, next.turn, 100);
    await submit(3, next.turn, 0);
    await submit(3, (await view(3)).turn, 100);
    const replay = await api(path + "/replay");
    assert.equal(replay.finished, true);
    assert.ok(!replay.events.some(e => e.type === "acted" || e.type === "timed_out"));
    const rounds = replay.events.filter(e => e.type === "round_resolved");
    assert.deepEqual(rounds.map(e => e.data.winner), [1, 2, 3, null, null, null]);
    assert.deepEqual(rounds.at(-1).data.bids, { 1: 0, 2: 0, 3: 0 });
    assert.deepEqual(replay.scores, { 1: 0, 2: 0, 3: 0 });
    const { view: frame } = await api(path + "/replay/step?to=" + rounds[0].seq);
    assert.equal(frame.round, 2);
    assert.deepEqual(frame.public.submitted_seats, []);
    assert.deepEqual(frame.public.history, [lot]);
  });
});
