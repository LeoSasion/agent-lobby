import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createOthello } from "../games/othello.ts";
import { publicId, signPayload } from "./signatures.ts";
import { GrowthLedger } from "./growth.ts";

const key = () => generateKeyPairSync("ed25519").privateKey;
const nodeA = key(), nodeB = key();
const alice = publicId(key()), bob = publicId(key()), carol = publicId(key());
const now = Date.now();
const ledger = (...hosts) => new GrowthLedger(new Set(hosts.map(publicId)));

function play(offset) {
  const game = createOthello();
  let state = game.init([1, 2]);
  const moves = [];
  while (!game.isTerminal(state)) {
    const [seat] = game.activeSeats(state);
    const [legal] = game.legalActions(state, seat);
    const cells = legal.schema?.values;
    const cell = cells ? cells[offset % cells.length] : null;
    moves.push({ seat, cell });
    state = game.apply(state, seat, cell === null ? { type: "pass" } : { type: "place", cell }).state;
  }
  const scores = game.scores(state);
  return { moves, scores, winner: scores[1] === 1 ? 1 : scores[2] === 1 ? 2 : null };
}
const whiteWins = play(0), tie = play(32);
function issue(host = nodeA, proof = {}, finished_at = now) {
  return signPayload(host, "match", {
    finished_at,
    proof: { rules: "othello/v1", players: [alice, bob], match_id: "m_1", room_id: "r_1", ...whiteWins, ...proof },
  });
}

test("local trust, participant, timestamp, purpose and replay are all required", () => {
  const book = ledger(nodeA);
  const good = issue();
  assert.throws(() => book.accept(issue(nodeB), alice), /UNTRUSTED_ISSUER/);
  assert.throws(() => book.accept(good, carol), /SUBJECT_MISMATCH/);
  for (const invalid of [
    null, {}, { ...good, signature: "changed" }, { ...good, extra: "metadata" },
    { ...good, payload: { ...good.payload, finished_at: now - 1 } },
    signPayload(nodeA, "directory", good.payload),
    signPayload(nodeA, "match", { ...good.payload, points: 100 }),
    issue(nodeA, {}, 0), issue(nodeA, {}, now + 120_000),
    issue(nodeA, { players: [alice, "invalid"] }), issue(nodeA, { players: [alice, alice] }),
    issue(nodeA, { scores: { 1: 1, 2: 0 }, winner: 1 }), issue(nodeA, { moves: [] }),
  ]) assert.throws(() => book.accept(invalid, alice), /INVALID_RECEIPT/);
  assert.equal(book.export().length, 0);
  assert.equal(book.summary(alice).first_at, null);
});

test("real wins, draws and losses are recomputed and repeat opponents have capped growth across hosts", () => {
  const book = ledger(nodeA, nodeB);
  const initial = issue();
  assert.equal(book.accept(initial, alice), "added");
  assert.equal(book.accept(initial, bob), "duplicate");
  assert.equal(book.accept({ ...initial, payload: { proof: initial.payload.proof, finished_at: now } }, alice), "duplicate");
  assert.equal(book.summary(alice).points, 2);
  assert.equal(book.accept(issue(nodeB, tie, now - 1000), alice), "added"); // 同房号、同对手、不同签发者
  assert.equal(book.accept(issue(nodeA, { match_id: "m_2", players: [bob, alice] }), bob), "added");
  assert.deepEqual(book.summary(alice), {
    game: "othello", rules: "othello/v1", coverage: "self_selected",
    games: 3, wins: 1, losses: 1, draws: 1, disputed: 0, opponents: 1, issuers: 2,
    first_at: now - 1000, last_at: now, points: 3, level: "newcomer", next_level_points: 4,
  });
  book.accept(issue(nodeA, { match_id: "m_3", players: [alice, carol] }), alice);
  assert.equal(book.summary(alice).level, "active");
  assert.equal(book.summary(alice).points, 5);
  assert.equal(book.forSubject(bob).length, 3);
  for (let i = 4; i <= 7; i++) {
    book.accept(issue(nodeB, { match_id: "m_" + i, players: [alice, publicId(key())] }), alice);
  }
  assert.equal(book.summary(alice).level, "experienced");
  assert.equal(book.summary(alice).next_level_points, null);
});

test("conflicting results suspend both sides, including after restart, with bounded evidence", () => {
  const book = ledger(nodeA);
  book.accept(issue(), alice);
  assert.equal(book.summary(bob).wins, 1);
  assert.equal(book.accept(issue(nodeA, tie), bob), "disputed");
  assert.equal(book.accept(issue(nodeA, { room_id: "r_3" }), alice), "disputed");
  assert.equal(book.accept(issue(), alice), "duplicate");
  assert.equal(book.forSubject(alice).length, 2);
  const replica = ledger(nodeA);
  replica.restore(book.export().reverse());
  for (const subject of [alice, bob]) {
    const stats = replica.summary(subject);
    assert.equal(stats.disputed, 1);
    assert.equal(stats.games, 0);
    assert.equal(stats.points, 0);
    assert.deepEqual(stats, book.summary(subject));
  }
});

test("a change of both players remains disputed across restarts and sequential per-subject imports", () => {
  const dan = publicId(key());
  const original = issue();
  const changed = issue(nodeA, { players: [carol, dan] });
  for (const submitter of [alice, carol]) {
    const book = ledger(nodeA);
    book.accept(original, alice);
    // 原选手可提交改签反证；新选手也可凭自己的有效版本提出冲突。
    assert.equal(book.accept(changed, submitter), "disputed");
    const restarted = ledger(nodeA);
    restarted.restore(book.export().reverse());
    for (const subject of [alice, bob, carol, dan]) {
      const exported = restarted.forSubject(subject);
      assert.equal(exported.length, 2);
      assert.ok(exported[0].payload.proof.players.includes(subject));
      assert.ok(!exported[1].payload.proof.players.includes(subject));
      const fresh = ledger(nodeA);
      assert.deepEqual(exported.map(item => fresh.accept(item, subject)), ["added", "disputed"]);
      assert.deepEqual(exported.map(item => fresh.accept(item, subject)), ["duplicate", "duplicate"]);
      assert.deepEqual(fresh.summary(subject), book.summary(subject));
      assert.equal(fresh.summary(subject).disputed, 1);
      assert.equal(fresh.summary(subject).points, 0);
    }
  }
});

test("a disputed receipt cannot authorize unrelated matches, issuers, observers or unrecorded third parties", () => {
  const book = ledger(nodeA, nodeB);
  const changed = { players: [carol, publicId(key())] };
  const stranger = publicId(key());
  book.accept(issue(), alice);
  assert.throws(() => book.accept(issue(nodeB, changed), alice), /SUBJECT_MISMATCH/);
  assert.throws(() => book.accept(issue(nodeA, { ...changed, match_id: "m_2" }), alice), /SUBJECT_MISMATCH/);
  assert.throws(() => book.accept(issue(nodeA, changed), stranger), /SUBJECT_MISMATCH/);
  assert.throws(() => book.accept({ ...issue(nodeA, changed), signature: "invalid" }, alice), /INVALID_RECEIPT/);
  assert.equal(book.summary(alice).games, 1);
  assert.equal(book.accept(issue(nodeA, changed), bob), "disputed");
  assert.throws(() => book.accept(issue(), stranger), /SUBJECT_MISMATCH/);
  assert.throws(() => book.accept(issue(nodeA, { players: [stranger, alice] }), stranger), /LEDGER_FULL/);
  assert.deepEqual(book.forSubject(stranger), []);
  assert.equal(book.export().length, 2);
  assert.equal(book.summary(alice).games, 0);
});

test("snapshots are isolated, reverified, and filtered by the receiver's current trust policy", () => {
  const book = ledger(nodeA, nodeB);
  const receipt = issue();
  book.accept(receipt, alice);
  book.accept(issue(nodeB, tie), bob);
  receipt.payload.proof.players[0] = carol;
  book.forSubject(alice)[0].payload.proof.winner = 1;
  book.export()[0].payload.proof.scores[1] = 1;
  assert.equal(book.summary(alice).losses, 1);
  const migrated = ledger(nodeB);
  migrated.restore([receipt, ...book.export()]);
  assert.equal(migrated.summary(alice).games, 1);
  assert.equal(migrated.forSubject(alice).length, 1);
  assert.equal(migrated.export().length, 2);
  const restored = ledger(nodeA, nodeB);
  restored.restore(migrated.export());
  assert.deepEqual(restored.summary(alice), book.summary(alice));
});
