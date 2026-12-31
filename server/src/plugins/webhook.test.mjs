import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import test from "node:test";
import { WebhookSeatDriver } from "../gateway/webhook.ts";

const view = { turn: 1, history: [{ type: "phase_started" }], deadline_ms: null };
const reply = JSON.stringify({ action: { type: "drift" }, turn: 1 });
const denied = error => ({ ok: false, error, legal_actions: [{ type: "drift" }] });

async function agent(t, respond, timeoutMs = 15000) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const payload = JSON.parse(await text(req));
    calls.push({ payload, id: req.headers["x-arena-delivery"] });
    respond(res, calls.length);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const driver = new WebhookSeatDriver({
    name: "pilot", url: "http://127.0.0.1:" + server.address().port,
    secret: "test-only", timeoutMs, slim: true,
  });
  return { driver, calls };
}

test("5xx retries keep delivery IDs, rejected actions get a new ID and stay slim", async t => {
  const { driver, calls } = await agent(t, (res, n) => {
    if (n === 1) res.writeHead(503).end();
    else res.end(reply);
  });
  let submitted = 0;
  await driver.act(view, async () => ++submitted === 1 ? denied("ILLEGAL_ACTION") : { ok: true });
  assert.equal(submitted, 2);
  assert.deepEqual(calls.map(c => c.payload.event), ["turn.start", "turn.start", "action.rejected"]);
  assert.equal(calls[0].id, calls[1].id);
  assert.notEqual(calls[1].id, calls[2].id);
  assert.ok(calls.every(c => c.payload.view.history.length === 0));
});

test("a closed connection, a stale turn or a finished match never causes a retry", async t => {
  const { driver, calls } = await agent(t, (res, n) => n === 1 ? res.destroy() : res.end(reply));
  let submitted = 0;
  await driver.act(view, () => { submitted++; return { ok: true }; });
  assert.equal(submitted, 0);
  for (const reason of ["STALE_VIEW：回合已变", "MATCH_FINISHED"]) {
    await driver.act(view, () => { submitted++; return denied(reason); });
  }
  assert.equal(submitted, 2);
  assert.equal(calls.length, 3);
});

test("the byte limit also applies to valid JSON sent in chunks", async t => {
  const { driver, calls } = await agent(t, res => {
    res.write(reply);
    res.end(" ".repeat(256 * 1024));
  });
  let submitted = 0;
  await driver.act(view, () => { submitted++; return { ok: true }; });
  assert.equal(submitted, 0);
  assert.equal(calls.length, 1);
});

for (const cancel of ["timeout", "reset"]) {
  test(cancel + " closes a pending body after headers arrive", { timeout: 12000 }, async t => {
    const received = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const { driver, calls } = await agent(t, res => {
      res.once("close", closed.resolve);
      res.write('{"action":');
      received.resolve();
    }, cancel === "timeout" ? 2000 : 30000);
    let submitted = 0;
    const pending = driver.act(view, () => { submitted++; return { ok: true }; });
    await received.promise;
    if (cancel === "reset") driver.reset();
    await pending;
    await closed.promise;
    assert.equal(submitted, 0);
    assert.equal(calls.length, 1);
  });
}

test("a late rejection cannot trigger a delivery after reset", { timeout: 12000 }, async t => {
  const { driver, calls } = await agent(t, res => res.end(reply), 30000);
  const submitted = Promise.withResolvers();
  const outcome = Promise.withResolvers();
  const pending = driver.act(view, () => { submitted.resolve(); return outcome.promise; });
  await submitted.promise;
  driver.reset();
  await pending;
  outcome.resolve(denied("ILLEGAL_ACTION"));
  await driver.act({ ...view, turn: 2 }, () => ({ ok: true }));
  assert.deepEqual(calls.map(c => c.payload.event), ["turn.start", "turn.start"]);
});
