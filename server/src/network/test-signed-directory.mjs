import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { discoverSignedRooms } from "./room-directory.mjs";
import { publicId, signPayload } from "./signatures.ts";

const room = {
  room_id: "r_same", game: "othello", seats: 2, players: 1, bots: 0, status: "waiting",
  joinable: true, match_id: null, portable: true, rules: "othello/v1",
};

async function peer(t, respond) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const server = createServer((req, res) => {
    assert.equal(req.method, "GET");
    assert.equal(req.url, "/api/v1/network/rooms");
    for (const field of ["authorization", "cookie", "x-seat-token", "x-room-token"]) {
      assert.equal(req.headers[field], undefined);
    }
    res.setHeader("Content-Type", "application/json");
    const now = Date.now();
    const issue = (fields = {}, purpose = "rooms") => signPayload(privateKey, purpose, {
      origin, issued_at: now, expires_at: now + 30_000, rooms: [room], ...fields,
    });
    respond(res, issue, now);
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return { origin, issuer: publicId(privateKey) };
}

test("按固定公钥和源地址分别验签，保留房间、规则与有效期，省略对端私有字段", async t => {
  const a = await peer(t, (res, issue) => res.end(JSON.stringify(issue({
    rooms: [{ ...room, host: "hidden", api_key: "hidden", issuer: "hidden", origin: "hidden" }],
    peers: ["hidden"],
  }))));
  const started = { ...room, status: "started", players: 2, joinable: false, match_id: "m_2" };
  const b = await peer(t, (res, issue) => res.end(JSON.stringify(issue({ rooms: [started] }))));
  const { nodes, rooms } = await discoverSignedRooms([a, b, { ...a, origin: a.origin + "/" }]);
  assert.equal(nodes.length, 2);
  assert.equal(rooms.length, 2);
  for (const [i, pin] of [a, b].entries()) {
    const { issued_at, expires_at } = nodes[i];
    assert.equal(expires_at - issued_at, 30_000);
    assert.deepEqual(nodes[i], { ...pin, ok: true, count: 1, issued_at, expires_at });
    assert.deepEqual(rooms[i], { ...pin, ...(i === 0 ? room : started), issued_at, expires_at });
  }
});

test("错签发者、篡改、错签名用途、错源、过期、未来与超长公告隔离，绝不回退未签名数据", async t => {
  const cases = [
    [issue => issue(), undefined],
    [issue => { const value = issue(); value.payload.rooms = []; return value; }, "INVALID_SIGNATURE"],
    [issue => issue({}, "match"), "INVALID_SIGNATURE"],
    [issue => issue({ origin: "https://other.example" }), "ORIGIN_MISMATCH"],
    [(issue, now) => issue({ issued_at: now - 20_000, expires_at: now }), "INVALID_WINDOW"],
    [(issue, now) => issue({ issued_at: now + 15_000 }), "INVALID_WINDOW"],
    [(issue, now) => issue({ expires_at: now + 30_001 }), "INVALID_WINDOW"],
    [issue => issue({ rooms: [{ ...room, portable: "true" }] }), "INVALID_ROOM"],
    [issue => issue({ rooms: [{ ...room, match_id: "m_started" }] }), "INVALID_ROOM"],
    [issue => issue({ rooms: [{ ...room, game: "werewolf_lite" }] }), "INVALID_ROOM"],
    [() => ({ rooms: [room] }), "INVALID_SIGNATURE"],
    [issue => issue(), "INVALID_SIGNATURE"],
  ];
  const pins = await Promise.all(cases.map(([build]) =>
    peer(t, (res, issue, now) => res.end(JSON.stringify(build(issue, now))))));
  pins.at(-1).issuer = pins[0].issuer;
  const { nodes, rooms } = await discoverSignedRooms(pins);
  assert.deepEqual(nodes.map(n => n.error), cases.map(c => c[1]));
  assert.equal(rooms.length, 1);
  assert.equal(rooms[0].origin, pins[0].origin);
});

test("先检查完整配置，拒绝公网站点明文 HTTP、含凭据地址、无效及冲突公钥", async t => {
  const a = await peer(t, () => assert.fail("不应访问"));
  const other = publicId(generateKeyPairSync("ed25519").privateKey);
  for (const entry of [
    { ...a, origin: "http://invalid.example" }, { ...a, origin: "https://user:pwd@invalid.example" },
    { ...a, origin: a.origin + "/?token=hidden" }, { ...a, issuer: "invalid" }, { ...a, issuer: other },
  ]) await assert.rejects(discoverSignedRooms([a, entry]), TypeError);
  await assert.rejects(discoverSignedRooms(Array(17).fill(a)), TypeError);
  await assert.rejects(discoverSignedRooms([a], { timeoutMs: 0 }), TypeError);
});

test("签名 CLI 保留部分成功退出码，拒绝重定向和超大响应", async t => {
  const a = await peer(t, (res, issue) => res.end(JSON.stringify(issue())));
  const b = await peer(t, res => res.writeHead(302, { location: a.origin + "/unexpected" }).end());
  const c = await peer(t, res => res.end(" ".repeat(512 * 1024 + 1)));
  const args = [a, b, c].map(pin => pin.origin + "=" + pin.issuer);
  const script = fileURLToPath(new URL("./room-directory.mjs", import.meta.url));
  const result = await new Promise(resolve => {
    execFile(process.execPath, ["--experimental-strip-types", script, "--signed", ...args],
      { timeout: 8000 }, (error, stdout) => resolve({ status: error?.code ?? 0, stdout }));
  });
  assert.equal(result.status, 3);
  const data = JSON.parse(result.stdout);
  assert.deepEqual(data.nodes.map(n => n.error), [undefined, "REDIRECT", "TOO_LARGE"]);
  assert.equal(data.rooms[0].issuer, a.issuer);
});
