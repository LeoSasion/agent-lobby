import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createMatch } from "../arena/lobby.ts";
import { createOthello } from "../games/othello.ts";
import { buildWitness, verifyWitness } from "./witness.ts";

const players = [1, 2].map(() => generateKeyPairSync("ed25519").publicKey
  .export({ format: "der", type: "spki" }).toString("base64url"));
// 固定 v1 棋谱。第九手后白子清零，双方必须各虚着一次。
const short = [44, 45, 46, 43, 26, 34, 42, 52, 60, null, null];
const draw = [
  19, 34, 41, 33, 44, 48, 32, 25, 16, 20, 43, 37, 26, 52, 40, 18, 50, 29, 30, 57,
  59, 22, 56, 17, 45, 31, 9, 61, 12, 21, 42, 3, 58, 49, 5, 1, 15, 13, 24, 11,
  14, 54, 38, 23, 8, 10, 6, 53, 51, 46, 47, 55, 4, 7, 63, 60, 39, 62, 2, 0,
];

function run(cells, botSeats = []) {
  let offset = 0;
  const drivers = players.map(() => ({
    name: "private-driver",
    async act(_view, submit) {
      if (!cells) return; // 内核写入 timed_out 和默认动作
      const cell = cells[offset++];
      const action = cell === null ? { type: "pass" } : { type: "place", cell };
      submit({ ...action, extra: "private-field" }, { reasoning: "private-thought" });
    },
  }));
  return createMatch({ game: createOthello(), id: "m_test", drivers, botSeats }).run();
}

test("public transcript contains only ordered keys, actions, IDs and the verified result", async () => {
  const result = await run(short);
  assert.match(JSON.stringify(result.events), /private-thought/);
  const proof = buildWitness(result, "r_test", players);
  const expected = {
    rules: "othello/v1", match_id: "m_test", room_id: "r_test", players,
    moves: short.map((cell, i) => ({ seat: 1 + i % 2, cell })),
    scores: { 1: 1, 2: 0 }, winner: 1,
  };
  assert.deepEqual(proof, expected);
  assert.deepEqual(verifyWitness(JSON.parse(JSON.stringify(proof))), expected);
});

test("full-board draw has equal scores and no winner", async () => {
  const proof = buildWitness(await run(draw), "r_draw", players);
  assert.equal(proof.winner, null);
  assert.deepEqual(proof.scores, { 1: 0.5, 2: 0.5 });
});

test("no credit for timed-out, substituted, failed, non-public or inconsistent logs", async () => {
  const build = result => buildWitness(result, "r_test", players);
  const timeout = await run(null);
  assert.ok(timeout.events.some(e => e.type === "timed_out"));
  assert.throws(() => build(timeout));
  const withBot = await run(short, [2]);
  assert.throws(() => build(withBot));
  const clean = await run(short);
  for (const change of [
    events => { events[0].data.game = "werewolf_lite"; },
    events => { events[0].data.seats.reverse(); },
    events => { events.find(e => e.type === "acted").visibility = { seats: [1] }; },
    events => { events.find(e => e.type === "acted").data.action.type = "unknown"; },
    events => { events[1].seq++; },
    events => { events.at(-1).type = "match_failed"; },
    events => { events.at(-1).data.scores = { 1: 0, 2: 1 }; },
  ]) {
    const result = structuredClone(clean);
    change(result.events);
    assert.throws(() => build(result), /Invalid Othello witness/);
  }
});

test("offline validation rejects illegal play, altered result, aliases and extra fields", async () => {
  const proof = buildWitness(await run(short), "r_test", players);
  for (const change of [
    p => { p.rules = "othello/v2"; },
    p => { p.room_id = ""; },
    p => { p.match_id = "r_other"; },
    p => { p.players[0] = p.players[1]; },
    p => { p.players[1] = "private-token"; },
    p => { p.players[1] = p.players[1].slice(0, -1) + "B"; }, // 非规范 base64url
    p => { p.seed = 1; },
    p => { p.moves[0].reasoning = "private-thought"; },
    p => { p.moves[0].seat = 2; },
    p => { p.moves[0].cell = 0; },
    p => { p.moves[0].cell = "44"; },
    p => { p.moves[0].cell = null; },
    p => { p.moves.pop(); },
    p => { p.moves.push({ seat: 2, cell: null }); },
    p => { p.moves = Array(121).fill(p.moves[0]); },
    p => { p.scores = { 1: 0, 2: 1 }; p.winner = 2; },
    p => { p.winner = null; },
    p => { p.scores.extra = 0; },
  ]) {
    const copy = structuredClone(proof);
    change(copy);
    assert.throws(() => verifyWitness(copy), /Invalid Othello witness/);
  }
});
