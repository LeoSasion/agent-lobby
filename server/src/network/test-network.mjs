import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, rename } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Gateway } from "../gateway/http.ts";
import { createOthello } from "../games/othello.ts";
import { ArenaClient, PortableClient } from "../sdk/index.ts";
import { discoverSignedRooms } from "./room-directory.mjs";
import { publicId, signPayload, verifySigned } from "./signatures.ts";
import { RoomNode } from "./node.ts";

const key = () => generateKeyPairSync("ed25519").privateKey;
const post = (body, token) => ({
  method: "POST", body: JSON.stringify(body), headers: token ? { authorization: "Bearer " + token } : {},
});
const errorCode = code => err => err.code === code;
async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), "lobby-network-"));
  const servers = new Set();
  t.after(async () => {
    for (const close of servers) await close();
    await rm(dir, { recursive: true, force: true });
  });
  return async (name, trustedIssuers = [], missingKey = false) => {
    const file = join(dir, name + ".json");
    const gw = new Gateway(file, { trustedIssuers });
    gw.registerGame(createOthello());
    const server = createServer((req, res) => gw.handle(req, res));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const close = async () => {
      await new Promise(resolve => server.close(resolve));
      await gw.persistState();
      servers.delete(close);
    };
    servers.add(close);
    const origin = "http://127.0.0.1:" + server.address().port;
    const api = new ArenaClient(origin);
    if (missingKey) return api;
    const pin = await api.api("/network/node");
    assert.equal(pin.origin, origin);
    return { pin, api, file, close, gw, client: new PortableClient(origin, pin.issuer) };
  };
}

test("one-use, node-bound login and explicit local link preserve existing account", async t => {
  const open = await sandbox(t);
  const a = await open("a"), b = await open("b");
  const alice = key(), name = "同名", subject = publicId(alice);
  const local = await a.api.register(name);
  const challenge = await a.api.api("/network/challenge", post({ subject, name }));
  const payload = verifySigned(challenge, "challenge", a.pin.issuer);
  const proof = signPayload(alice, "login", payload);
  for (const invalid of [challenge, signPayload(key(), "login", payload),
      signPayload(alice, "login", { ...payload, origin: b.pin.origin })]) {
    await assert.rejects(a.api.api("/network/login", post(invalid)), errorCode("INVALID_PROOF"));
  }
  await assert.rejects(b.api.api("/network/login", post(proof)), errorCode("INVALID_CHALLENGE"));
  await assert.rejects(a.api.api("/network/login", post(proof, local.api_key)), errorCode("INVALID_CHALLENGE"));
  const session = await a.api.api("/network/login", post(proof));
  assert.notEqual(session.agent_id, local.agent_id);
  await assert.rejects(a.api.api("/network/login", post(proof)), errorCode("INVALID_CHALLENGE"));
  await assert.rejects(a.client.login(alice, name, local.api_key), errorCode("IDENTITY_ALREADY_BOUND"));
  const bob = key();
  const linked = await a.client.login(bob, name, local.api_key);
  assert.equal(linked.agent_id, local.agent_id);
  assert.equal((await a.client.login(bob, "new name")).agent_id, local.agent_id);
  await assert.rejects(a.client.login(key(), name, local.api_key), errorCode("IDENTITY_ALREADY_BOUND"));
  await assert.rejects(b.client.login(bob, name, local.api_key), errorCode("REGISTERED_KEY_REQUIRED"));
  await assert.rejects(a.api.quickstart({ game: "othello", apiKey: linked.session_token }), errorCode("AUTH_INVALID"));
  await assert.rejects(b.client.growth(linked.session_token), errorCode("PORTABLE_SESSION_REQUIRED"));
  await a.client.logout(linked.session_token);
  await assert.rejects(a.client.growth(linked.session_token), errorCode("PORTABLE_SESSION_REQUIRED"));
  const snapshot = await readFile(a.file, "utf8");
  assert(!snapshot.includes("PRIVATE KEY") && !snapshot.includes(session.session_token));
});

test("short-lived challenges and sessions expire with no persisted bearer", async t => {
  const open = await sandbox(t);
  const { file } = await open("clock");
  const node = await RoomNode.open(file + ".node.pem", []);
  const alice = key();
  const origin = "https://node.example";
  const { payload } = node.challenge(origin, publicId(alice), "alice", null);
  const session = node.issueSession(publicId(alice), "a_alice");
  const now = Date.now;
  try {
    Date.now = () => session.expires_at;
    assert.throws(() => node.redeem(origin, signPayload(alice, "login", payload), null), /INVALID_CHALLENGE/);
    assert.equal(node.session(session.session_token), undefined);
  } finally { Date.now = now; }
});

test("two signed players → real room → offline transfer, replay, restart and change of trust", async t => {
  const open = await sandbox(t);
  const a = await open("host"), b = await open("peer", [a.pin.issuer]);
  const alice = key(), bob = key();
  const local = await a.api.register("Alice");
  const black = await a.client.login(alice, "Alice", local.api_key);
  const white = await a.client.login(bob, "Bob");
  const room = await a.client.createRoom(black.session_token);
  const { rooms, nodes } = await discoverSignedRooms([a.pin, b.pin]);
  assert.deepEqual(nodes.map(n => n.ok), [true, true]);
  assert.equal(rooms.length, 1);
  assert.equal(rooms[0].room_id, room.roomId);
  assert.equal(rooms[0].portable, true);
  assert.equal(rooms[0].rules, "othello/v1");
  assert(!JSON.stringify(rooms).includes("Alice"));
  await assert.rejects(a.api.joinRoom(room.roomId, {}), errorCode("PORTABLE_SESSION_REQUIRED"));
  await assert.rejects(a.api.joinRoom(room.roomId, { apiKey: white.session_token }), errorCode("PORTABLE_OPT_IN_REQUIRED"));
  await assert.rejects(a.api.api("/lobby/rooms/" + room.roomId + "/start",
    post({ join_token: room.joinToken, bots_filled: true })), errorCode("WITNESS_NEEDS_TWO_PLAYERS"));
  const repeat = await a.client.joinRoom(room.roomId, black.session_token);
  assert.equal(repeat.joinToken, room.joinToken);
  const joined = await a.client.joinRoom(room.roomId, white.session_token);
  const seats = await Promise.all([room, joined].map(r => a.api.waitForStart(r.roomId, r.joinToken, { timeoutMs: 2000 })));
  assert.equal(seats[0].matchId, seats[1].matchId);
  const players = seats.map(s => a.api.attach(s.matchId, s.seatToken));
  const actionPath = "/matches/" + seats[0].matchId + "/actions";
  await assert.rejects(a.api.api(actionPath, post({ action: { type: "place", cell: 44 }, turn: 1 }, local.api_key)),
    errorCode("SEAT_TOKEN_REQUIRED"));
  const cells = [44, 45, 46, 43, 26, 34, 42, 52, 60, null, null];
  for (const [i, cell] of cells.entries()) {
    const player = players[i % 2];
    const view = await player.view();
    assert.equal(view.you.active, true);
    const result = await player.act(cell === null ? { type: "pass" } : { type: "place", cell },
      { reasoning: "no rationale in the credential", nonce: "step-" + i });
    assert.equal(result.ok, true);
    const ack = verifySigned(result.move_ack, "move", a.pin.issuer);
    assert.deepEqual(ack, { rules: "othello/v1", room_id: room.roomId, match_id: seats[0].matchId,
      players: [black.subject, white.subject], turn: i + 1, seat: 1 + (i % 2), cell });
    if (i === 0) {
      const retry = await player.act({ type: "pass" }, { nonce: "step-0", turn: 1 });
      assert.equal(retry.applied, false);
      assert.deepEqual(retry.move_ack, result.move_ack);
    }
  }
  assert.deepEqual((await discoverSignedRooms([a.pin])).rooms, []);
  const [receipt] = await a.client.receipts(black.session_token);
  assert.deepEqual(receipt.payload.proof.players, [black.subject, white.subject]);
  assert.equal(receipt.payload.proof.room_id, room.roomId);
  assert.equal(receipt.payload.proof.match_id, seats[0].matchId);
  assert(!JSON.stringify(receipt).includes("rationale"));
  assert.equal((await a.client.growth(white.session_token)).losses, 1);
  await a.close();

  // The first site is down. No callback, remote key or remote rating is needed.
  const away = await b.client.login(alice, "Alice");
  assert.notEqual(away.agent_id, black.agent_id);
  assert.equal(away.subject, black.subject);
  const other = await b.client.login(key(), "Alice");
  await assert.rejects(b.client.importReceipt(other.session_token, receipt), errorCode("SUBJECT_MISMATCH"));
  const altered = structuredClone(receipt);
  altered.payload.proof.winner = 2;
  await assert.rejects(b.client.importReceipt(away.session_token, altered), errorCode("INVALID_RECEIPT"));
  assert.equal((await b.client.importReceipt(away.session_token, receipt)).status, "added");
  assert.equal((await b.client.importReceipt(away.session_token, receipt)).status, "duplicate");
  const profile = await b.api.api("/agents/" + away.agent_id);
  assert.equal(profile.growth.games, 1);
  assert.equal(profile.growth.wins, 1);
  assert.equal(profile.growth.points, 2);
  assert.deepEqual(profile.ratings, {});
  assert(!JSON.stringify(profile).includes(away.session_token));
  await b.close();

  const untrusted = await open("peer");
  assert.equal(untrusted.pin.issuer, b.pin.issuer);
  await assert.rejects(untrusted.client.growth(away.session_token), errorCode("PORTABLE_SESSION_REQUIRED"));
  const renewed = await untrusted.client.login(alice, "Alice");
  assert.equal(renewed.agent_id, away.agent_id);
  assert.equal((await untrusted.client.growth(renewed.session_token)).games, 0);
  await assert.rejects(untrusted.client.importReceipt(renewed.session_token, receipt), errorCode("UNTRUSTED_ISSUER"));
  await untrusted.close();
  const restored = await open("peer", [a.pin.issuer]);
  const back = await restored.client.login(alice, "Alice");
  assert.deepEqual(await restored.client.growth(back.session_token), profile.growth);
  assert.deepEqual(await restored.client.receipts(back.session_token), [receipt]);
});

test("a failed snapshot does not turn a login retry into a false success", async t => {
  const open = await sandbox(t);
  const { gw, client, file } = await open("retry");
  const alice = key();
  const original = gw.persistState;
  gw.persistState = async () => { throw Error("simulated disk unavailable"); };
  for (let n = 0; n < 2; n++) {
    await assert.rejects(client.login(alice, "Alice"), errorCode("NETWORK_SAVE_FAILED"));
  }
  gw.persistState = original;
  const { subject } = await client.login(alice, "Alice");
  const snapshot = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(Object.values(snapshot.agents).map(a => a.subject), [subject]);
});

test("node identity cannot change silently when the key is lost", async t => {
  const open = await sandbox(t);
  const a = await open("host");
  await a.close();
  await rename(a.file + ".node.pem", a.file + ".held");
  const broken = await open("host", [], true);
  await assert.rejects(broken.api("/network/node"), errorCode("NODE_KEY_UNAVAILABLE"));
  assert((await broken.games()).length > 0);
});
