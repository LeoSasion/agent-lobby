// node --experimental-strip-types --test src/cli/test-run-agent.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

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
function run(url, { key, code = agent, timeout = 3000, command } = {}) {
  const env = { ...process.env, TEST_SECRET: 'secret' };
  delete env.ARENA_API_KEY;
  if (key) env.ARENA_API_KEY = key;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['--experimental-strip-types', runner, '--url', url, '--game', 'othello',
      '--timeout-ms', String(timeout), '--', ...(command ?? [process.execPath, '-e', code])],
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
