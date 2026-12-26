/** One-use signed RPC. Only the application decides which authenticated peers may act. */
import { randomBytes, type KeyObject } from "node:crypto";
import { once } from "node:events";
import * as http from "node:http";
import * as https from "node:https";
import { normalizeOrigin, parsePublic, publicId, signPayload, verifySigned } from "../network/signatures.ts";

const HELLO = "/v1/collab/challenge";
const CALL = "/v1/collab/call";
const REQUEST_LIMIT = 64 * 1024;
const REPLY_LIMIT = 256 * 1024;
const TTL = 30_000;
const randomId = () => randomBytes(24).toString("base64url");
const validId = (s: unknown) => typeof s === "string" && /^[\w-]{32}$/.test(s);

type Challenge = { actor: string; id: string; nonce: string; expiresAt: number };
type Request = { target: string; id: string; nonce: string; body: unknown };
type Reply = { actor: string; request: string } & ({ result: unknown } | { error: string });

export class RpcError extends Error {
  constructor(code: string) { super(code); this.name = "RpcError"; }
}

async function read(message: http.IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of message) {
    size += chunk.length;
    if (size > limit) throw new RpcError("TOO_LARGE");
    chunks.push(chunk);
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  return JSON.parse(text) as unknown;
}

export async function listen(key: KeyObject, handler: (actor: string, body: unknown) => unknown,
    options: { host?: string; port?: number; tls?: { cert: Buffer; key: Buffer } } = {}) {
  const target = publicId(key);
  const host = options.host === "localhost" ? "127.0.0.1" : (options.host ?? "127.0.0.1");
  if (!options.tls && host !== "127.0.0.1" && host !== "::1") throw new RpcError("TLS_REQUIRED");
  // A restart drops all outstanding challenges. Command deduplication belongs in durable storage.
  const pending = new Map<string, Challenge>();
  function dispatch(path: string, input: unknown) {
    const now = Date.now();
    if (path === HELLO) {
      const { actor, id } = input as { actor: string; id: string };
      parsePublic(actor);
      if (!validId(id)) throw new RpcError("INVALID_CHALLENGE");
      for (const [nonce, challenge] of pending) {
        if (challenge.expiresAt > now) break;
        pending.delete(nonce);
      }
      if (pending.size >= 4096) throw new RpcError("BUSY");
      const challenge = { actor, id, nonce: randomId(), expiresAt: now + TTL };
      pending.set(challenge.nonce, challenge);
      return signPayload(key, "collab/v1/challenge", challenge);
    }
    const { issuer: actor, signature } = input as { issuer: string; signature: string };
    const req = verifySigned<Request>(input, "collab/v1/request", actor);
    const ticket = pending.get(req.nonce);
    if (req.target !== target || !ticket || ticket.actor !== actor || ticket.id !== req.id ||
        ticket.expiresAt <= now || !Object.hasOwn(req, "body")) throw new RpcError("INVALID_REQUEST");
    pending.delete(req.nonce);
    const binding = { actor, request: signature };
    try {
      const result = handler(actor, req.body);
      return signPayload(key, "collab/v1/reply", { ...binding, result });
    } catch (err) {
      const error = err instanceof RpcError && /^[A-Z0-9_]{1,64}$/.test(err.message) ? err.message : "INTERNAL";
      return signPayload(key, "collab/v1/reply", { ...binding, error });
    }
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    res.setHeader("cache-control", "no-store");
    if (req.method !== "POST" || (req.url !== HELLO && req.url !== CALL)) {
      res.writeHead(404).end();
      return;
    }
    const limit = req.url === HELLO ? 1024 : REQUEST_LIMIT;
    if (Number(req.headers["content-length"]) > limit) {
      res.writeHead(413, { connection: "close" }).end();
      return;
    }
    try {
      const json = JSON.stringify(dispatch(req.url, await read(req, limit)));
      if (Buffer.byteLength(json) > REPLY_LIMIT) {
        res.writeHead(500).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(json);
    } catch {
      res.writeHead(400).end();
    }
  }

  const server = options.tls ? https.createServer(options.tls, handle) : http.createServer(handle);
  server.requestTimeout = 10_000;
  server.setTimeout(10_000);
  server.listen(options.port ?? 0, host);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new RpcError("NO_ADDRESS");
  const name = host.includes(":") ? "[" + host + "]" : host;
  const origin = (options.tls ? "https://" : "http://") + name + ":" + address.port;
  const close = () => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  return { origin, close };
}

export async function call(key: KeyObject, origin: string, serverId: string, body: unknown,
    options: { ca?: Buffer; timeoutMs?: number } = {}): Promise<unknown> {
  const actor = publicId(key), id = randomId();
  parsePublic(serverId);
  const url = new URL(normalizeOrigin(origin));
  if (url.protocol === "http:" && url.hostname === "localhost") url.hostname = "127.0.0.1";
  const signal = AbortSignal.timeout(options.timeoutMs ?? 10_000);

  async function post(path: string, value: unknown) {
    const json = JSON.stringify(value);
    const length = Buffer.byteLength(json);
    if (length > REQUEST_LIMIT) throw new RpcError("TOO_LARGE");
    const transport = url.protocol === "https:" ? https : http;
    const req = transport.request(new URL(path, url), {
      method: "POST", signal, agent: false, ca: options.ca, rejectUnauthorized: true,
      headers: { "content-type": "application/json", "content-length": length },
    });
    const response = once(req, "response");
    req.end(json);
    const [res] = await response as [http.IncomingMessage];
    if (res.statusCode !== 200) {
      res.destroy();
      throw new RpcError("RPC_REJECTED");
    }
    return read(res, REPLY_LIMIT);
  }

  const hello = await post(HELLO, { actor, id });
  const ticket = verifySigned<Challenge>(hello, "collab/v1/challenge", serverId);
  if (ticket.actor !== actor || ticket.id !== id || !validId(ticket.nonce) ||
      !Number.isSafeInteger(ticket.expiresAt) || ticket.expiresAt <= Date.now()) {
    throw new RpcError("INVALID_CHALLENGE");
  }
  const request = signPayload(key, "collab/v1/request", { target: serverId, id, nonce: ticket.nonce, body });
  const reply = verifySigned<Reply>(await post(CALL, request), "collab/v1/reply", serverId);
  if (reply.actor !== actor || reply.request !== request.signature) throw new RpcError("INVALID_REPLY");
  if ("error" in reply) throw new RpcError(reply.error);
  return reply.result;
}
