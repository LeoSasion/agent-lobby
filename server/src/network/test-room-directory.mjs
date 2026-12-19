import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { discoverRooms } from "./room-directory.mjs";

const room = { room_id: "r_1", game: "othello", seats: 2, players: 1, bots: 0, status: "waiting", joinable: true };

async function mock(t, respond) {
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    respond(req, res);
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return "http://127.0.0.1:" + server.address().port;
}

function cli(...origins) {
  const script = fileURLToPath(new URL("./room-directory.mjs", import.meta.url));
  return new Promise(resolve => {
    execFile(process.execPath, [script, ...origins], { timeout: 8000 },
      (error, stdout, stderr) => resolve({ status: error?.code ?? 0, stdout, stderr }));
  });
}

test("两个节点可以有同名房间，发起请求不带席位或登录凭据，输出只留白名单字段", async t => {
  let requests = 0;
  const extra = await mock(t, (_, res) => { assert.fail("不能读取对端引用的其他地址"); });
  const respond = (req, res) => {
    requests++;
    assert.equal(req.url, "/api/v1/lobby/rooms");
    assert.equal(req.method, "GET");
    for (const field of ["authorization", "cookie", "x-seat-token", "x-room-token"]) {
      assert.equal(req.headers[field], undefined);
    }
    res.end(JSON.stringify({ peers: [extra], rooms: [{
      ...room, host: "hidden", names: ["hidden"], seats_view: [{ avatar: extra }],
      origin: extra, api_key: "hidden", seat_token: "hidden",
    }] }));
  };
  const a = await mock(t, respond), b = await mock(t, respond);
  const data = await discoverRooms([a, b, a + "/"]);
  assert.equal(requests, 2);
  assert.deepEqual(data.nodes, [a, b].map(origin => ({ origin, ok: true, count: 1 })));
  assert.deepEqual(data.rooms, [a, b].map(origin => ({ origin, ...room })));
});

test("离线、重定向与响应体挂起均有明确错误，其他源继续可用", async t => {
  const a = await mock(t, (_, res) => res.end(JSON.stringify({ rooms: [room] })));
  const closed = await mock(t, (req) => req.socket.destroy());
  const never = await mock(t, (_, res) => { res.write('{"rooms":['); });
  const redirect = await mock(t, (_, res) => res.writeHead(302, { location: a + "/unexpected" }).end());
  const data = await discoverRooms([a, closed, never, redirect], { timeoutMs: 450 });
  assert.deepEqual(data.nodes.map(n => n.error), [undefined, "UNAVAILABLE", "TIMEOUT", "REDIRECT"]);
  assert.deepEqual(data.rooms, [{ origin: a, ...room }]);
});

test("异常数据、重复房号、超量目录、超长分块响应均拒收", async t => {
  const values = ["{", "{}", JSON.stringify({ rooms: [{ ...room, players: 3 }] }),
    JSON.stringify({ rooms: [room, room] }), JSON.stringify({ rooms: Array(65).fill(room) })];
  const origins = await Promise.all(values.map(value => mock(t, (_, res) => res.end(value))));
  origins.push(await mock(t, (_, res) => {
    res.write(" ".repeat(262145));
    res.end(" ".repeat(262145));
  }));
  const data = await discoverRooms(origins);
  assert.deepEqual(data.nodes.map(n => n.error),
    ["INVALID_JSON", "INVALID_ROOMS", "INVALID_ROOM", "INVALID_ROOM", "TOO_MANY_ROOMS", "TOO_LARGE"]);
  assert.deepEqual(data.rooms, []);
});

test("先校验所有配置再访问节点，不接受含凭据或查询参数的地址", async t => {
  const a = await mock(t, () => assert.fail("不能访问"));
  for (const v of [[], Array(17).fill(a), [a, "file:///"], [a + "/rooms"], [a + "?token=x"],
    [a + "#fragment"], [a.replace("://", "://user:secret@")]]) {
    await assert.rejects(discoverRooms(v), TypeError);
  }
  await assert.rejects(discoverRooms([a], { timeoutMs: -1 }), TypeError);
});

test("CLI 区分空目录、部分可用、全不可用和错误配置", async t => {
  const empty = await mock(t, (_, res) => res.end('{"rooms":[]}'));
  const fail = await mock(t, (_, res) => res.writeHead(503).end("secret"));
  assert.equal((await cli(empty)).status, 0);
  const result = await cli(empty, fail);
  assert.equal(result.status, 3);
  assert.equal(JSON.parse(result.stdout).nodes[1].error, "HTTP_503");
  assert.doesNotMatch(result.stdout + result.stderr, /secret/);
  assert.equal((await cli(fail)).status, 1);
  assert.equal((await cli()).status, 2);
});
