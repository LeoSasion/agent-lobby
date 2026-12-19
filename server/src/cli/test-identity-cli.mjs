import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createOthello } from '../games/othello.ts';
import { Gateway } from '../gateway/http.ts';
import { publicId, signPayload } from '../network/signatures.ts';
import { ArenaClient } from '../sdk/client.ts';

const cli = fileURLToPath(new URL('./identity.mjs', import.meta.url));
const key = () => generateKeyPairSync('ed25519').privateKey;

function run(args, { apiKey, exit = 0 } = {}) {
  const env = { ...process.env };
  delete env.ARENA_API_KEY;
  if (apiKey) env.ARENA_API_KEY = apiKey;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['--experimental-strip-types', cli, ...args],
      { env, timeout: 15_000, windowsHide: true }, (error, stdout, stderr) => {
        try {
          assert.doesNotMatch(stdout + stderr, /PRIVATE KEY|"session_token"|"api_key"|"ps_[\w-]{43}"/);
          if (apiKey) assert.ok(!(stdout + stderr).includes(apiKey));
          assert.equal(error?.code ?? 0, exit, stderr);
          resolve(JSON.parse(stdout || stderr.trim().split('\n').at(-1)));
        } catch (e) { reject(e); }
      });
  });
}

async function fixture(t, trustedIssuers = []) {
  const root = await mkdtemp(join(tmpdir(), 'arena-identity-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const gw = new Gateway(join(root, 'state.json'), { trustedIssuers });
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url.split('/').at(-1), auth: req.headers.authorization });
    gw.handle(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const arena = new ArenaClient(origin);
  const { issuer } = await arena.api('/network/node');
  const pem = join(root, 'agent.pem');
  const { subject } = await run(['init', pem]);
  return { pem, origin, issuer, arena, subject, requests, args: [pem, origin, issuer], file: join(root, 'copy.json') };
}

test('init is exclusive, only explicit link sends the local key, profile logs out', async t => {
  const { pem, origin, arena, subject, requests, args } = await fixture(t);
  const data = await readFile(pem);
  if (process.platform !== 'win32') assert.equal((await stat(pem)).mode & 0o777, 0o600);
  assert.equal((await run(['init', pem], { exit: 1 })).error, 'IDENTITY_EXISTS');
  assert.deepEqual(await readFile(pem), data);
  const local = await arena.register('existing');
  const apiKey = local.api_key;
  assert.equal((await run(['link', ...args], { exit: 1 })).error, 'LOCAL_KEY_REQUIRED');
  await run(['link', pem, origin, publicId(key())], { apiKey, exit: 1 });
  assert.ok(requests.every(r => !r.auth));
  const linked = await run(['link', ...args], { apiKey });
  assert.equal(linked.agent_id, local.agent_id);
  assert.equal(linked.subject, subject);
  assert.equal(linked.growth.games, 0);
  assert.deepEqual(await run(['profile', ...args], { apiKey }), linked);
  assert.deepEqual(requests.filter(r => r.auth === 'Bearer ' + apiKey).map(r => r.path), ['challenge', 'login']);
  const logouts = requests.filter(r => r.path === 'logout');
  assert.equal(logouts.length, 2);
  for (const { auth } of logouts) await assert.rejects(
    arena.api('/network/growth', { headers: { authorization: auth } }), e => e.status === 401);
});

function issue(node, subject) {
  const game = createOthello(), moves = [];
  let state = game.init([1, 2]);
  while (!game.isTerminal(state)) {
    const [seat] = game.activeSeats(state);
    const [legal] = game.legalActions(state, seat);
    const cell = legal.schema?.values[0] ?? null;
    moves.push({ seat, cell });
    state = game.apply(state, seat, cell === null ? { type: 'pass' } : { type: 'place', cell }).state;
  }
  const scores = game.scores(state);
  return signPayload(node, 'match', { finished_at: Date.now(), proof: {
    rules: 'othello/v1', match_id: 'm_game', room_id: 'r_game', players: [subject, publicId(key())],
    moves, scores, winner: scores[1] === 1 ? 1 : scores[2] === 1 ? 2 : null,
  } });
}

test('import validates locally, handles runner JSON and signed evidence, and round-trips an export', async t => {
  const node = key();
  const { subject, requests, args, file } = await fixture(t, [publicId(node)]);
  const receipt = issue(node, subject);
  const load = async (data, exit = 0) => {
    await writeFile(file, JSON.stringify(data));
    return run(['import', ...args, file], { exit });
  };
  const count = requests.length;
  assert.equal((await load({ ...receipt, signature: 'modified' }, 1)).error, 'INVALID_RECEIPT');
  assert.equal((await load({ subject: publicId(key()), receipts: [receipt] }, 1)).error, 'SUBJECT_MISMATCH');
  assert.equal(requests.length, count);
  const added = await load({ subject, receipt, receipt_status: 'verified' });
  assert.equal(added.status, 'added');
  assert.equal(added.growth.points, 2);
  assert.equal((await load(receipt)).status, 'duplicate');
  const copy = await run(['export', ...args]);
  assert.deepEqual(copy, { subject, receipts: [receipt] });
  assert.equal((await load(copy)).status, 'duplicate');
  const partial = await load({ receipts: [receipt, issue(key(), subject)] }, 1);
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.results.map(x => x.status), ['duplicate', 'failed']);
  assert.equal(partial.results[1].error, 'UNTRUSTED_ISSUER');
  assert.equal((await run(['profile', ...args])).growth.games, 1);
});
