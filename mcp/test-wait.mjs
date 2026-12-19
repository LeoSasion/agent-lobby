/** 只使用本机临时端口及独立状态文件。node --test mcp/test-wait.mjs */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, unlink, rmdir, writeFile } from "node:fs/promises";

test("MCP 拒绝误用其他节点的身份文件和未绑定的旧文件", async t => {
  const dir = await mkdtemp(join(tmpdir(), "arena-origin-"));
  const file = join(dir, "identity.json");
  t.after(async () => { await unlink(file); await rmdir(dir); });
  const arena = "http://127.0.0.1:18817";
  for (const gateway of ["http://127.0.0.1:18818", undefined]) {
    await writeFile(file, JSON.stringify({gateway,api_key:"fixture_private_key"}));
    const r = spawnSync(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("server.ts", import.meta.url))], {
      env:{...process.env,ARENA_LEGACY_URL:"",ARENA_URL:arena,ARENA_STATE:file},input:"",timeout:5000,encoding:"utf8",windowsHide:true
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr,/状态文件未绑定/);
    assert.doesNotMatch(r.stdout+r.stderr,/fixture_private_key/);
  }
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "arena-wait-"));
  const file = join(dir, "state.json");
  let seat = 0;
  const actions = [];
  const views = [];
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    const send = obj => res.end(JSON.stringify(obj));
    if (req.url === "/api/v1/lobby/quickstart") {
      seat++;
      return send({ match_id: "m" + seat, seat_token: "s" + seat, seat_id: 1, seats: 2, api_key: "local" });
    }
    assert.equal(req.headers["x-seat-token"], "s" + seat);
    assert.equal(req.headers.authorization, undefined);
    if (req.url === "/api/v1/matches/m" + seat + "/actions") {
      let body = "";
      for await (const chunk of req) body += chunk;
      actions.push(JSON.parse(body));
      return send({ ok: true, applied: true });
    }
    assert.equal(req.url, "/api/v1/matches/m" + seat + "/view");
    const item = views.shift();
    if (typeof item === "function") return item(res);
    send(item ?? view("waiting", 1, seat));
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const child = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("server.ts", import.meta.url))], {
    env: { ...process.env, ARENA_URL: "http://127.0.0.1:" + server.address().port, ARENA_STATE: file },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(async () => {
    child.kill();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await unlink(file).catch(e => { if (e.code !== "ENOENT") throw e; });
    await rmdir(dir);
  });
  let id = 0;
  const pending = new Map();
  createInterface({ input: child.stdout }).on("line", line => {
    const msg = JSON.parse(line);
    pending.get(msg.id)(msg.result);
    pending.delete(msg.id);
  });
  function rpc(method, params = {}) {
    return new Promise(resolve => {
      pending.set(++id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  function tool(name, args = {}) {
    return rpc("tools/call", { name, arguments: args });
  }
  return { views, actions, tool, rpc, joinMatch: () => tool("arena_join", { game: "othello" }) };
}

const text = result => result.content[0].text;
const value = result => JSON.parse(text(result));
const view = (status, turn, n = 1) => ({
  match_id: "m" + n, turn, phase: status === "finished" ? "finished" : "move",
  you: { seat: 1, status, active: status === "active" }, private: { my_view: true },
  legal_actions: status === "active" ? [{ type: "pass" }] : [],
});

test("等待返回可行动视图，不阻塞 ping，动作使用可见的 turn", { timeout: 8000 }, async t => {
  const { tool, rpc, joinMatch, views, actions } = await fixture(t);
  assert.ok((await rpc("tools/list")).tools.some(x => x.name === "arena_wait"));
  assert.equal((await tool("arena_wait")).isError, true);
  await joinMatch();
  views.push(view("waiting", 8), view("active", 9), view("active", 9));
  const waiting = tool("arena_wait");
  const first = await Promise.race([waiting.then(() => "wait"), rpc("ping").then(() => "ping")]);
  assert.equal(first, "ping");
  assert.deepEqual(value(await waiting), view("active", 9));
  assert.deepEqual(value(await tool("arena_view")), view("active", 9));
  assert.equal(value(await tool("arena_act", { action: { type: "pass" } })).ok, true);
  assert.equal(actions[0].turn, 9);
});

test("出局和终局立即返回，等待正常到期与网关故障可区分", { timeout: 8000 }, async t => {
  const { tool, joinMatch, views } = await fixture(t);
  await joinMatch();
  for (const status of ["eliminated", "finished"]) {
    views.push(view(status, 15));
    assert.deepEqual(value(await tool("arena_wait")), view(status, 15));
  }
  for (const timeout_ms of [1, null, 101.1, "100", 30001]) {
    assert.equal((await tool("arena_wait", { timeout_ms })).isError, true);
  }
  const wait = () => tool("arena_wait", { timeout_ms: 200 });
  assert.deepEqual(value(await wait()), { waiting: true, reason: "timeout", match_id: "m1" });
  views.push(res => res.writeHead(503).end("{}"), res => res.end("bad"), view("spectator", 9),
    view("active", 1, 99), res => res.write("{"));
  for (const err of [/HTTP 503/, /JSON/, /视图/, /视图/, /VIEW_TIMEOUT/]) {
    const result = await wait();
    assert.equal(result.isError, true);
    assert.match(text(result), err);
  }
});

test("换局取消挂起请求，新席位的动作不会带上旧令牌", { timeout: 8000 }, async t => {
  const { tool, joinMatch, views, actions } = await fixture(t);
  await joinMatch();
  views.push(view("active", 45));
  assert.equal(value(await tool("arena_wait")).turn, 45);
  const started = new Promise(resolve => views.push(res => { res.write("{"); resolve(); }));
  const old = tool("arena_wait");
  await started;
  await joinMatch();
  const result = await old;
  assert.equal(result.isError, true);
  assert.match(text(result), /SEAT_CHANGED/);
  views.push(view("active", 1, 2));
  assert.equal(value(await tool("arena_wait")).match_id, "m2");
  await tool("arena_act", { action: { type: "pass" } });
  assert.equal(actions[0].turn, 1);
});
