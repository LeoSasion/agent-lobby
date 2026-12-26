import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { publicId, signPayload, verifySigned } from "../../network/signatures.ts";
import { call, listen, RpcError } from "../transport.ts";

const key = () => generateKeyPairSync("ed25519").privateKey;

test("签名的响应绑定节点与请求，只向调用者返回明确的业务错误", async t => {
  const server = key(), client = key(), target = publicId(server);
  const node = await listen(server, (actor, body) => {
    if (body === "deny") throw new RpcError("DENIED");
    if (body === "error") throw new Error("private data");
    return { actor, body };
  });
  t.after(node.close);
  const invoke = (body: unknown) => call(client, node.origin, target, body);
  assert.deepEqual(await invoke({ op: "list" }), { actor: publicId(client), body: { op: "list" } });
  await assert.rejects(invoke("deny"), { name: "RpcError", message: "DENIED" });
  await assert.rejects(invoke("error"), { name: "RpcError", message: "INTERNAL" });
  await assert.rejects(invoke("x".repeat(65536)), /TOO_LARGE/);
  await assert.rejects(call(client, node.origin, publicId(key()), {}), /Invalid signature/);
  await assert.rejects(listen(server, () => ({}), { host: "0.0.0.0" }), /TLS_REQUIRED/);
  await assert.rejects(call(client, "http://example.invalid", target, {}), /HTTPS/);
});

test("挑战仅使用一次，拒绝过期、错签、错目标、错误调用者及超限请求", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const server = key(), client = key(), target = publicId(server);
  let accepted = 0;
  const node = await listen(server, () => ++accepted);
  t.after(node.close);
  const actor = publicId(client), id = randomBytes(24).toString("base64url");
  const post = (path: string, input: unknown) => fetch(node.origin + "/v1/collab/" + path, {
    method: "POST", body: JSON.stringify(input),
  });
  async function challenge() {
    const answer = await (await post("challenge", { actor, id })).json();
    const { nonce } = verifySigned<{ nonce: string }>(answer, "collab/v1/challenge", target);
    return { target, id, nonce, body: {} };
  }
  const proof = await challenge();
  const valid = signPayload(client, "collab/v1/request", proof);
  for (const value of [
    signPayload(client, "collab/v1/request", { ...proof, target: actor }),
    signPayload(key(), "collab/v1/request", proof),
    signPayload(client, "login", proof),
    { ...valid, payload: { ...proof, body: null } },
  ]) assert.equal((await post("call", value)).status, 400);
  assert.equal((await post("call", valid)).status, 200);
  assert.equal((await post("call", valid)).status, 400);
  assert.equal((await post("call", "x".repeat(65536))).status, 413);
  const old = signPayload(client, "collab/v1/request", await challenge());
  t.mock.timers.tick(30_001);
  assert.equal((await post("call", old)).status, 400);
  assert.equal(accepted, 1);
});

test("不跟随重定向，拒绝错配的签名响应并执行总时限", async t => {
  const server = key(), client = key(), target = publicId(server);
  let mode = "redirect", count = 0;
  const fake = createServer(async (req, res) => {
    count++;
    if (mode === "redirect") return void res.writeHead(307, { location: "/elsewhere" }).end();
    if (mode === "timeout") return;
    let data = "";
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    const hello = req.url?.endsWith("/challenge");
    const response = hello
      ? { ...body, nonce: randomBytes(24).toString("base64url"), expiresAt: Date.now() + 30_000 }
      : { actor: body.issuer, request: "other", result: true };
    res.end(JSON.stringify(signPayload(server, hello ? "collab/v1/challenge" : "collab/v1/reply", response)));
  });
  fake.listen(0, "127.0.0.1");
  await once(fake, "listening");
  t.after(() => { fake.close(); fake.closeAllConnections(); });
  const address = fake.address();
  assert.ok(address && typeof address !== "string");
  const invoke = (timeoutMs?: number) => call(client, "http://127.0.0.1:" + address.port, target, {}, { timeoutMs });
  await assert.rejects(invoke(), /RPC_REJECTED/);
  assert.equal(count, 1);
  mode = "reply";
  await assert.rejects(invoke(), /INVALID_REPLY/);
  mode = "timeout";
  await assert.rejects(invoke(100), { name: "AbortError" });
});

test("HTTPS 校验 TLS 信任链和签名身份", async t => {
  if (spawnSync("openssl", ["version"]).status !== 0) return t.skip("OpenSSL CLI unavailable");
  const dir = await mkdtemp(join(tmpdir(), "lobby-tls-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const certFile = join(dir, "cert.pem"), keyFile = join(dir, "key.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyFile, "-out", certFile],
    { stdio: "ignore" });
  const tls = { cert: await readFile(certFile), key: await readFile(keyFile) };
  const server = key(), client = key(), target = publicId(server);
  const node = await listen(server, () => "ok", { tls });
  t.after(node.close);
  await assert.rejects(call(client, node.origin, target, {}));
  assert.equal(await call(client, node.origin, target, {}, { ca: tls.cert }), "ok");
});
