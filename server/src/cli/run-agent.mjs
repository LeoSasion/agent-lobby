#!/usr/bin/env node
/**
 * Local JSON Lines runner, Node >= 22.18. Only run a trusted program and gateway.
 * The child receives active AgentView lines (opponent text is untrusted data).
 * Reply once per line with {"turn": <view.turn>, "action": {...}}. Logs go to stderr.
 * On a rejected move the same turn may be offered again with runner_error.
 * Guest by default. Set ARENA_API_KEY to reuse an existing identity. A key by
 * itself never proves registration. Old gateways without identity_kind are legacy.
 * For portable Othello, unset ARENA_API_KEY and pass --identity, --issuer and
 * --room together. The PEM stays local. Only the parent signs login challenges.
 * --timeout-ms caps one decision. --max-ms caps the entire session.
 */
import { spawn } from 'node:child_process';
import { createPrivateKey, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { ArenaClient, ArenaApiError } from '../sdk/client.ts';
import { PortableClient } from '../sdk/portable.ts';
import { parsePublic, publicId, verifySigned } from '../network/signatures.ts';
import { GrowthLedger } from '../network/growth.ts';

const usage = 'node --experimental-strip-types src/cli/run-agent.mjs --url http://127.0.0.1:8787 --game othello [--name NAME] [--seats N] [--timeout-ms 30000] [--max-ms 1800000] [--identity KEY.pem --issuer NODE_ID --room new|r_ID] -- python -u src/cli/example-agent.py';
const roomIdPattern = /^r_[A-Za-z0-9_-]{1,96}$/;
const fail = code => { throw new Error(code); };
const valid = n => Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647;
const argv = process.argv.slice(2);
if (argv[0] === '--help') {
  console.log(usage);
  process.exit(0);
}

function options() {
  const sep = argv.indexOf('--');
  if (sep < 1 || !argv[sep + 1]) fail('USAGE');
  const keys = ['url', 'game', 'name', 'seats', 'timeout-ms', 'max-ms', 'identity', 'issuer', 'room'];
  const { values: v } = parseArgs({
    args: argv.slice(0, sep), options: Object.fromEntries(keys.map(k => [k, { type: 'string' }]))
  });
  const url = URL.parse(v.url ?? '');
  if (!url || url.username || url.password || url.search || url.hash || !v.game) fail('USAGE');
  if (!(url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) fail('HTTPS_REQUIRED');
  const seats = v.seats === undefined ? undefined : Number(v.seats);
  const timeout = Number(v['timeout-ms'] ?? 30_000), max = Number(v['max-ms'] ?? 1_800_000);
  if (!valid(timeout) || !valid(max) || (seats !== undefined && !valid(seats))) fail('USAGE');
  const { identity, issuer, room } = v;
  if (identity !== undefined || issuer !== undefined || room !== undefined) {
    if (process.env.ARENA_API_KEY !== undefined) fail('MIXED_CREDENTIALS');
    if (!identity || !issuer || !room || (room !== 'new' && !roomIdPattern.test(room)) ||
        v.game !== 'othello' || (seats !== undefined && seats !== 2) || url.href !== url.origin + '/') fail('USAGE');
    try { parsePublic(issuer); } catch { fail('INVALID_ISSUER'); }
  }
  return { url: url.href, game: v.game, name: v.name, timeout, max, seats, identity, issuer, room, command: argv.slice(sep + 1) };
}

let child;
function stop() {
  if (!child || child.exitCode !== null) return;
  child.stdin.end();
  child.kill();
  setTimeout(() => child.kill('SIGKILL'), 500).unref();
}
// Never forward the parent environment wholesale. This is credential hygiene, not a sandbox.
async function start([exe, ...args]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(path|pathext|systemroot|windir|tmp|tmpdir|temp|lang|lc_all)$/i.test(k)));
  child = spawn(exe, args, { env: { ...env, PYTHONIOENCODING: 'utf-8' }, shell: false,
    windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdin.on('error', () => {}); // a closed stdout rejects the pending read
  await once(child, 'spawn');
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  return async (frame, ms) => {
    if (ms <= 0) fail('DECISION_TIMEOUT');
    let timer;
    try {
      child.stdin.write(JSON.stringify(frame) + '\n');
      const line = await Promise.race([lines.next(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('DECISION_TIMEOUT')), ms);
      })]);
      if (line.done) fail('AGENT_EXITED');
      let reply;
      try { reply = JSON.parse(line.value); } catch { fail('INVALID_JSON'); }
      if (reply?.turn !== frame.turn) fail('TURN_MISMATCH');
      if (typeof reply.action?.type !== 'string') fail('INVALID_ACTION');
      return reply.action;
    } finally { clearTimeout(timer); }
  };
}

// Retry reads and idempotent actions only. Never replay quickstart after transport failure.
async function retry(send, until = Infinity) {
  for (let i = 0; ; i++) {
    try { return await send(); }
    catch (err) {
      const delay = 150 * 2 ** i;
      if (!(err instanceof ArenaApiError) || (err.status !== 0 && err.status < 500)
          || i >= 2 || performance.now() + delay >= until) throw err;
      await sleep(delay);
    }
  }
}

async function quickstart({ url, game, name, seats, command, timeout }) {
  const client = new ArenaClient(url, { requestTimeoutMs: 8_000 });
  const apiKey = process.env.ARENA_API_KEY;
  // quickstart alone treats an unknown key as a new guest. Fail closed instead.
  if (apiKey !== undefined && !apiKey.trim()) fail('AUTH_INVALID');
  const identity = apiKey && await retry(() => client.api('/agents/me', {
    headers: { authorization: 'Bearer ' + apiKey }
  }));
  if (apiKey && !identity?.agent_id) fail('AUTH_INVALID');
  const identityKind = !identity ? 'guest'
    : ['registered', 'guest'].includes(identity.identity_kind) ? identity.identity_kind : 'legacy';
  const decide = await start(command);
  const match = await client.quickstart({ game, seats, name, apiKey });
  if (identity && match.agentId !== identity.agent_id) fail('IDENTITY_MISMATCH');
  return play(match, decide, timeout, identityKind);
}

async function runPortable({ url, name, identity, issuer, room, command, max, timeout }) {
  let key;
  try {
    const pem = await readFile(identity);
    try { key = createPrivateKey({ key: pem, format: 'pem' }); }
    finally { pem.fill(0); }
    if (key.asymmetricKeyType !== 'ed25519') fail('INVALID_IDENTITY');
  } catch { fail('INVALID_IDENTITY'); }
  const subject = publicId(key);
  const client = new PortableClient(new URL(url).origin, issuer);
  const { session_token: token, agent_id: agentId } = await client.login(key, name ?? 'agent-' + subject.slice(-8));
  try {
    const decide = await start(command);
    const { roomId, joinToken } = room === 'new' ? await client.createRoom(token) : await client.joinRoom(room, token);
    if (!roomIdPattern.test(roomId) || (room !== 'new' && roomId !== room) || !joinToken) fail('INVALID_ROOM');
    if (room === 'new') console.error(JSON.stringify({ room_id: roomId, issuer }));
    const { matchId, seatToken, seatId } = await client.arena.waitForStart(roomId, joinToken, {
      pollMs: 250, timeoutMs: Math.min(max, 300_000),
    });
    if (!/^m_[A-Za-z0-9_-]{1,96}$/.test(matchId) || ![1, 2].includes(seatId)) fail('INVALID_RECEIPT');
    const match = client.arena.attach(matchId, seatToken, { agentId });
    return await play(match, decide, timeout, 'portable', { client, token, issuer, roomId, seatId, subject, acks: [] });
  } finally {
    // Sessions also expire on the node if the process or connection is interrupted.
    await client.logout(token).catch(() => {});
  }
}

// Keep the completed game's result even if the node is no longer reachable.
// Never print unchecked remote data as an independently verified receipt.
async function checkReceipt({ client, token, issuer, roomId, subject, seatId, acks }, matchId, scores) {
  let receipts;
  try { receipts = await retry(() => client.receipts(token)); }
  catch { return { receipt_status: 'unavailable' }; }
  try {
    const ledger = new GrowthLedger(new Set([issuer]));
    let receipt;
    for (const item of receipts) {
      if (item.issuer !== issuer || item.payload.proof.match_id !== matchId) continue;
      if (ledger.accept(item, subject) === 'disputed') return { receipt_status: 'disputed' };
      receipt = item;
    }
    if (!receipt) return { receipt_status: 'not_issued' };
    const proof = receipt.payload.proof;
    if (proof.room_id !== roomId || proof.players[seatId - 1] !== subject || !isDeepStrictEqual(proof.scores, scores)) {
      return { receipt_status: 'invalid' };
    }
    const turns = proof.moves.flatMap((m, i) => m.seat === seatId ? [i + 1] : []);
    if (turns.length !== acks.length || acks.some(({ payload }, i) =>
      payload.turn !== turns[i] || payload.cell !== proof.moves[turns[i] - 1].cell ||
      !isDeepStrictEqual(payload.players, proof.players))) return { receipt_status: 'disputed' };
    return { receipt_status: 'verified', receipt };
  } catch { return { receipt_status: 'invalid' }; }
}

async function play(match, decide, timeout, identityKind, portable) {
  if (!match.matchId || !match.seatToken) fail('INVALID_RECEIPT');
  let sentTurn = -1, previous = -1, rejected = 0, error, accepted = 0, expired = 0;
  for (;;) {
    const began = performance.now();
    const view = await retry(() => match.view());
    if (view.match_id !== match.matchId || !view.you || view.you.seat < 1) fail('INVALID_VIEW');
    if (portable && (view.you.seat !== portable.seatId || view.game !== 'othello')) fail('INVALID_VIEW');
    if (view.you.status === 'finished' || view.phase === 'finished') {
      const scores = view.result?.scores;
      if (!scores || scores[view.you.seat] === undefined) fail('UNSETTLED');
      const events = await retry(() => match.events());
      if (events.some(e => e.type === 'match_failed')) fail('MATCH_FAILED');
      const timeouts = events.filter(e => e.type === 'timed_out' && e.data.seat === view.you.seat).length;
      const result = { match_id: match.matchId, agent_id: match.agentId, identity_kind: identityKind,
        seat: view.you.seat, scores, accepted, expired, timeouts };
      if (!portable) return result;
      return { ...result, subject: portable.subject, issuer: portable.issuer, room_id: portable.roomId,
        move_acks: portable.acks, ...await checkReceipt(portable, match.matchId, scores) };
    }
    if (!view.you.active || view.you.submitted || sentTurn === view.turn) {
      await sleep(250);
      continue;
    }
    const { turn } = view;
    if (!Number.isSafeInteger(turn) || turn < previous) fail('INVALID_TURN');
    if (previous !== turn) { rejected = 0; error = undefined; previous = turn; }
    const deadline = view.ms_remaining == null ? Infinity : began + view.ms_remaining;
    const budget = Math.min(timeout, deadline - performance.now() - 100);
    const action = await decide(error ? { ...view, runner_error: error } : view, budget);
    if (performance.now() >= deadline) fail('DECISION_TIMEOUT');
    const nonce = randomUUID();
    const r = await retry(() => match.act(action, { turn, nonce }), deadline);
    if (r.ok && (r.applied || r.replayed)) {
      if (portable) {
        const { issuer, subject, roomId, seatId, acks } = portable;
        let ack;
        try { ack = verifySigned(r.move_ack, 'move', issuer); }
        catch { fail('INVALID_MOVE_ACK'); }
        if (ack?.match_id !== match.matchId || ack.room_id !== roomId || ack.seat !== seatId ||
            ack.rules !== 'othello/v1' || ack.turn !== turn || !Array.isArray(ack.players) ||
            ack.players.length !== 2 || ack.players[seatId - 1] !== subject ||
            ack.cell !== (action.type === 'pass' ? null : action.cell)) fail('MOVE_ACK_MISMATCH');
        acks.push(r.move_ack);
      }
      sentTurn = turn;
      accepted++;
    } else if (r.status === 422 && ['STALE_VIEW', 'NOT_YOUR_TURN', 'MATCH_FINISHED',
        'DUPLICATE_ACTION', 'NONCE_EXPIRED'].includes(r.code)) {
      sentTurn = turn;
      expired++;
    } else if (r.status === 422 && ++rejected <= 2) {
      error = r.code ?? 'ILLEGAL_ACTION';
    } else fail('ACTION_REJECTED');
  }
}

function abort(code, status) {
  stop();
  console.error(JSON.stringify({ error: code }));
  process.exit(status);
}
process.once('SIGINT', () => abort('INTERRUPTED', 130));
process.once('SIGTERM', () => abort('STOPPED', 143));
let timer;
try {
  const config = options();
  timer = setTimeout(() => abort('SESSION_TIMEOUT', 1), config.max);
  const result = config.room ? await runPortable(config) : await quickstart(config);
  console.log(JSON.stringify(result));
  if (result.timeouts) process.exitCode = 2;
} catch (err) {
  const code = err instanceof ArenaApiError ? 'HTTP_' + err.status
    : /^[A-Z_]+$/.test(err.message) ? err.message : err.code === 'ENOENT' ? 'AGENT_NOT_FOUND' : 'RUNNER_FAILED';
  console.error(JSON.stringify({ error: code }));
  if (code === 'USAGE') console.error(usage);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  stop();
}
