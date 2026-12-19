// node --experimental-strip-types --test src/cli/test-run-agent.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { publicId } from '../network/signatures.ts';

const runner = fileURLToPath(new URL('./run-agent.mjs', import.meta.url));
const agent = `
  if (process.env.ARENA_API_KEY || process.env.TEST_SECRET) process.exit(78);
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const v = JSON.parse(line);
    if (!v.you.active || v.you.submitted || v.seat_token || v.api_key) process.exit(79);
    console.log(JSON.stringify({turn:v.turn,action:{type:v.runner_error?'corrected':'place'}}));
  });`;

async function gateway(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}
function run(url, { key, code = agent, timeout = 3000, command, args = [], game = 'othello' } = {}) {
  const env = { ...process.env, TEST_SECRET: 'secret' };
  delete env.ARENA_API_KEY;
  if (key) env.ARENA_API_KEY = key;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['--experimental-strip-types', runner, '--url', url, '--game', game,
      '--timeout-ms', String(timeout), ...args, '--', ...(command ?? [process.execPath, '-e', code])],
    { env, timeout: 20_000, windowsHide: true }, (error, stdout, stderr) => {
      if (error?.killed) return reject(error);
      resolve({ exit: error?.code ?? 0, stdout, stderr });
    });
  });
}

const receipt = { match_id: 'm', agent_id: 'a', seat_token: 'st_hidden', api_key: 'sk_hidden' };
const active = (turn, yes = true) => ({ match_id: 'm', turn, ms_remaining: 5000,
  you: { active: yes, submitted: !yes, seat: 1, status: yes ? 'active' : 'waiting' } });

test('registered identity, waiting, nonce retry, rejection correction, stale turn and settlement', async t => {
  const calls = [];
  const url = await gateway(t, async (req, res) => {
    const send = (body, status = 200) => { res.writeHead(status); res.end(JSON.stringify(body)); };
    if (req.url.endsWith('/agents/me') || req.url.endsWith('/quickstart')) {
      assert.equal(req.headers.authorization, 'Bearer sk_hidden');
      return send(req.method === 'GET' ? { agent_id: 'a', identity_kind: 'registered' } : receipt);
    }
    assert.equal(req.headers['x-seat-token'], receipt.seat_token);
    assert.equal(req.headers.authorization, undefined);
    if (req.url.endsWith('/view')) {
      return send([active(1,false), active(2), active(2), active(3), active(3), active(4), active(6),
        { match_id: 'm', you: { seat: 1, status: 'finished' }, result: { scores: { 1: 1, 2: 0 } } }
      ][views++]);
    }
    if (req.url.includes('/events?')) return send({ events: [{ type: 'timed_out', data: { seat: 2 } }] });
    let raw = '';
    for await (const chunk of req) raw += chunk;
    calls.push(JSON.parse(raw));
    switch (calls.length) {
      case 1: return send({}, 503);
      case 2: return send({ ok: true, replayed: true, applied: false });
      case 3: return send({ code: 'ILLEGAL_ACTION' }, 422);
      case 5: return send({ code: 'STALE_VIEW' }, 422);
      default: return send({ ok: true, applied: true });
    }
  });
  let views = 0;
  const result = await run(url, { key: receipt.api_key });
  assert.equal(result.exit, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /sk_hidden|st_hidden/);
  assert.deepEqual(JSON.parse(result.stdout), { match_id: 'm', agent_id: 'a', identity_kind: 'registered',
    seat: 1, accepted: 3, expired: 1, timeouts: 0, scores: { 1: 1, 2: 0 } });
  assert.deepEqual(calls.map(x => x.turn), [2, 2, 3, 3, 4, 6]);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(new Set(calls.map(x => x.nonce)).size, 5);
  assert.equal(calls[3].action.type, 'corrected');
});

test('invalid identity never falls back to a guest', async t => {
  const url = await gateway(t, (req, res) => {
    assert.equal(req.url, '/api/v1/agents/me');
    res.writeHead(401).end('{}');
  });
  const out = await run(url, { key: 'bad' });
  assert.equal(out.exit, 1);
  assert.match(out.stderr, /HTTP_401/);
});

test('portable options require an Ed25519 identity, pinned issuer and one Othello room before connecting', async t => {
  let requests = 0;
  const url = await gateway(t, (_, res) => { requests++; res.writeHead(400).end('{}'); });
  const dir = await mkdtemp(join(tmpdir(), 'runner-identity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'other-key.pem');
  const other = generateKeyPairSync('x25519').privateKey;
  await writeFile(path, other.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  const issuer = publicId(generateKeyPairSync('ed25519').publicKey);
  const pair = ['--identity', path, '--issuer', issuer];
  const args = [...pair, '--room', 'new'];
  for (const [options, expected] of [
    [{ args: pair }, 'USAGE'],
    [{ args: ['--room', 'new'] }, 'USAGE'],
    [{ args: [...pair, '--room', 'r_a/other'] }, 'USAGE'],
    [{ args: [...args, '--seats', '3'] }, 'USAGE'],
    [{ args, game: 'werewolf' }, 'USAGE'],
    [{ args, key: 'sk_local_only' }, 'MIXED_CREDENTIALS'],
    [{ args: ['--identity', path, '--issuer', 'fake', '--room', 'new'] }, 'INVALID_ISSUER'],
    [{ args: [...pair, '--room', 'r_example'] }, 'INVALID_IDENTITY'],
  ]) {
    const out = await run(url, options);
    assert.equal(out.exit, 1);
    assert.equal(JSON.parse(out.stderr.split('\n')[0]).error, expected);
    assert.doesNotMatch(out.stderr + out.stdout, /sk_local_only|other-key|PRIVATE KEY/);
  }
  assert.equal(requests, 0);
});

test('reused guest keys and old servers do not grant registered status', async t => {
  const url = await gateway(t, (req, res) => {
    if (req.url.endsWith('/agents/me')) {
      const identity_kind = req.headers.authorization === 'Bearer sk_guest' ? 'guest' : undefined;
      return res.end(JSON.stringify({ agent_id: 'a', identity_kind }));
    }
    if (req.url.endsWith('/quickstart')) return res.end(JSON.stringify(receipt));
    if (req.url.includes('/events?')) return res.end(JSON.stringify({ events: [{ type: 'timed_out', data: { seat: 1 } }] }));
    res.end(JSON.stringify({ match_id: 'm', you: { seat: 1, status: 'finished' }, result: { scores: { 1: 0 } } }));
  });
  for (const [key, kind] of [['sk_guest', 'guest'], ['sk_old', 'legacy']]) {
    const out = await run(url, { key });
    assert.equal(out.exit, 2);
    assert.equal(JSON.parse(out.stdout).identity_kind, kind);
    assert.equal(JSON.parse(out.stdout).timeouts, 1);
  }
  const insecure = await run('http://example.invalid', { key: 'sk_private' });
  assert.equal(insecure.exit, 1);
  assert.match(insecure.stderr, /HTTPS_REQUIRED/);
});

test('guest process errors and stale replies cannot be submitted', async t => {
  const url = await gateway(t, (req, res) => {
    assert.equal(req.headers.authorization, undefined);
    assert.ok(req.url.endsWith('/quickstart') || req.url.endsWith('/view'));
    res.end(JSON.stringify(req.method === 'GET' ? active(3) : receipt));
  });
  for (const [code, expected] of [
    ['console.log("invalid")', 'INVALID_JSON'],
    ['console.log(JSON.stringify({turn:2,action:{type:"pass"}}))', 'TURN_MISMATCH'],
    ['process.stdin.resume()', 'DECISION_TIMEOUT'],
  ]) {
    const out = await run(url, { code, timeout: 900 });
    assert.equal(out.exit, 1);
    assert.match(out.stderr, new RegExp(expected));
  }
});

test('real Othello gateway and Python example', { skip: !process.env.ARENA_TEST_PYTHON }, async t => {
  const { Gateway } = await import('../gateway/http.ts');
  const { createOthello } = await import('../games/othello.ts');
  const gw = new Gateway('unused-runner-test-' + process.pid + '.json');
  gw.registerGame(createOthello());
  // Bind only to loopback, without the production autosave timer or signal handlers.
  const url = await gateway(t, (req, res) => gw.handle(req, res));
  const command = [process.env.ARENA_TEST_PYTHON, '-u', fileURLToPath(new URL('./example-agent.py', import.meta.url))];
  const signup = await fetch(url + '/api/v1/agents', { method:'POST', body: JSON.stringify({ name: 'player' }) });
  const account = await signup.json();
  assert.ok(account.api_key);
  const profile = await (await fetch(url + '/api/v1/agents/me', {
    headers: { authorization: 'Bearer ' + account.api_key }
  })).json();
  for (const key of [undefined, account.api_key]) {
    const out = await run(url, { key, command });
    assert.equal(out.exit, 0, out.stderr);
    const summary = JSON.parse(out.stdout);
    assert.equal(summary.identity_kind, key ? profile.identity_kind ?? 'legacy' : 'guest');
    if (key) assert.equal(summary.agent_id, account.agent_id);
    assert.ok(summary.accepted > 0);
    assert.equal(summary.timeouts, 0);
  }
});

test('two local runners retain matching signed moves and a replayable result', async t => {
  const { Gateway } = await import('../gateway/http.ts');
  const { createOthello } = await import('../games/othello.ts');
  const { discoverSignedRooms } = await import('../network/room-directory.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'runner-duel-'));
  const gw = new Gateway(join(dir, 'state.json'));
  gw.registerGame(createOthello());
  const url = await gateway(t, (req, res) => gw.handle(req, res));
  const pin = await (await fetch(url + '/api/v1/network/node')).json();
  const files = [join(dir, 'black.pem'), join(dir, 'white.pem')];
  for (const path of files) {
    const key = generateKeyPairSync('ed25519').privateKey;
    await writeFile(path, key.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  }
  const code = [
    "require('node:readline').createInterface({input:process.stdin}).on('line', line => {",
    "  const {turn} = JSON.parse(line);",
    "  const cell = [44,45,46,43,26,34,42,52,60,null,null][turn - 1];",
    "  const action = cell === null ? {type:'pass'} : {type:'place', cell};",
    "  console.log(JSON.stringify({turn,action}));",
    "});",
  ].join('\n');
  const play = (i, room) => run(url, { code, args: ['--issuer', pin.issuer, '--identity', files[i],
    '--room', room, '--max-ms', '15000'] });
  const black = play(0, 'new');
  t.after(async () => {
    await black.catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  let room;
  for (let i = 0; i < 100 && !room; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    [room] = (await discoverSignedRooms([pin])).rooms;
  }
  assert.ok(room?.joinable);
  const results = await Promise.all([black, play(1, room.room_id)]);
  const [a, b] = results.map(r => {
    assert.equal(r.exit, 0, r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /PRIVATE KEY|ps_[\w-]{43}|session_token|seat_token|api_key/);
    const result = JSON.parse(r.stdout);
    assert.equal(result.receipt_status, 'verified');
    assert.equal(result.move_acks.length, result.accepted);
    assert.equal(result.timeouts, 0);
    return result;
  });
  assert.deepEqual(a.receipt, b.receipt);
  assert.equal(a.accepted + b.accepted, 11);
  assert.equal(a.receipt.payload.proof.winner, 1);
});
