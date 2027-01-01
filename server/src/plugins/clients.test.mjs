import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Gateway } from "../gateway/http.ts";
import { ArenaClient } from "../sdk/client.ts";
import { loadCatalog } from "./catalog.ts";

async function planet(t, { terminalPhase = "finished", display } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "arena-clients-"));
  const path = join(dir, "games.json");
  const race = { id: "star_race", version: "1.0.0", module: "./star-race.mjs", display };
  const source = await readFile(new URL("../../examples/star-race.mjs", import.meta.url), "utf8");
  await writeFile(join(dir, "star-race.mjs"), source.replace('"finished"', JSON.stringify(terminalPhase)));
  await writeFile(path, JSON.stringify({ games: [race] }));
  const catalog = await loadCatalog(path);
  const gw = new Gateway(join(dir, "gateway.json"), { catalog });
  await gw.ready;
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    gw.handle(req, res).catch(e => gw.failErr(res, e));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const url = "http://127.0.0.1:" + server.address().port;
  return { api: new ArenaClient(url), requests, dir, rulesId: catalog[0].rulesId };
}

test("SDK exposes installed rules and requires an explicit retry when listing terms change", async t => {
  const { api, requests, rulesId } = await planet(t);
  assert.deepEqual(await api.games(), [{
    id: "star_race", name: "星港接力", minSeats: 2, maxSeats: 2, defaultTimeoutMs: 15000,
    source: "installed", author: "灯塔星 · 晚灯", version: "1.0.0", rulesId,
    records: "session", houseBots: true, portable: false,
  }]);
  const game = "star_race";
  const room = await api.createRoom({ game, rulesId, records: "session" });
  for (const terms of [{ rulesId: "old" }, { records: "ranked" }]) {
    const before = requests.length;
    const error = { status: 409, code: "GAME_TERMS_CHANGED" };
    await assert.rejects(api.quickstart({ game, ...terms }), error);
    await assert.rejects(api.createRoom({ game, ...terms }), error);
    await assert.rejects(api.joinRoom(room.roomId, terms), error);
    assert.equal(requests.length, before + 3);
  }
  assert.equal((await api.roomStatus(room.roomId)).players, 1);
});

test("SDK players can read the planet's instructions and labels before joining", async t => {
  const display = { summary: "恰好抵达第 11 格获胜。", phases: { flight: "航行" }, fields: { position: "位置" } };
  const { api, requests } = await planet(t, { display });
  const [game] = await api.games();
  assert.deepEqual(game.display, display);
  assert.deepEqual(requests, ["/api/v1/games"]);
});

test("MCP exposes plugin capabilities and forwards optional terms on all three entry points", { timeout: 45000 }, async t => {
  const { api, requests, dir, rulesId } = await planet(t);
  const game = "star_race";
  const { roomId } = await api.createRoom({ game });
  const script = fileURLToPath(new URL("../../../mcp/server.ts", import.meta.url));
  const child = spawn(process.execPath, ["--experimental-strip-types", script], {
    env: { ...process.env, ARENA_URL: api.url, ARENA_STATE: join(dir, "mcp.json") },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = once(child, "close");
  t.after(async () => { child.kill(); await closed; });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const response = JSON.parse((await replies.next()).value);
    assert.equal(response.id, id);
    return response.result;
  }
  const call = (name, args) => rpc("tools/call", { name, arguments: args });
  const list = (await call("arena_games")).content[0].text;
  for (const part of [game, "installed", "灯塔星 · 晚灯", "1.0.0", rulesId, "session", '"house_bots":true', '"portable":false']) {
    assert.ok(list.includes(part), list);
  }
  const { tools } = await rpc("tools/list");
  for (const name of ["arena_join", "arena_join_room", "arena_queue"]) {
    const schema = tools.find(tool => tool.name === name).inputSchema;
    assert.equal(schema.properties.rules_id.type, "string");
    assert.deepEqual(schema.properties.records.enum, ["session", "replay", "ranked"]);
    const args = name === "arena_join_room" ? { room_id: roomId } : { game };
    for (const terms of [{ rules_id: "old" }, { records: "ranked" }]) {
      const before = requests.length;
      const result = await call(name, { ...args, ...terms });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /GAME_TERMS_CHANGED/);
      assert.equal(requests.length, before + 1);
    }
  }
  const ticket = await call("arena_queue", { game, rules_id: rulesId, records: "session" });
  assert.match(ticket.content[0].text, /已进入匹配队列/);
});

test("SDK and CLI finish a third-party game with its own terminal phase", { timeout: 45000 }, async t => {
  const { api, rulesId } = await planet(t, { terminalPhase: "landed" });
  const opts = { game: "star_race", rulesId, records: "session" };
  const match = await api.quickstart(opts);
  let last;
  for await (const view of match.views(10, 10)) {
    assert.notEqual(last?.phase, "landed", "must stop after the terminal view");
    if (view.you.active) assert.equal((await match.act({ type: "drift" })).ok, true);
    last = view;
  }
  assert.equal(last.phase, "landed");
  assert.deepEqual(match.result.scores, last.result.scores);
  const cli = await api.quickstart(opts);
  const script = fileURLToPath(new URL("../cli/play.ts", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath,
    ["--experimental-strip-types", script, api.url, cli.matchId, cli.seatToken], { timeout: 20000 });
  assert.match(stdout, /drift/);
  assert.match(stdout, /对局结束/);
  assert.doesNotMatch(stdout, /被拒/);
});
