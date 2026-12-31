/**
 * 客户端只读房间目录。仅使用调用者预先指定的可信源，不接受对端推荐的服务器。
 * node src/network/room-directory.mjs http://127.0.0.1:8787 http://127.0.0.1:8788
 * node --experimental-strip-types src/network/room-directory.mjs --signed <origin>=<issuer> ...
 * 房间标识是 (origin, room_id)。每个源只返回自己的公开列表窗口。
 */
import { pathToFileURL } from "node:url";
import { normalizeOrigin, parsePublic, verifySigned } from "./signatures.ts";

const MAX_NODES = 16;
const MAX_BYTES = 512 * 1024;
const MAX_ROOMS = 64;
const MAX_LIFETIME_MS = 30_000;

class DirectoryError extends Error {}

function parseOrigin(value) {
  const url = typeof value === "string" && URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol) ||
      url.username || url.password || url.href !== url.origin + "/") {
    throw new TypeError("请输入不带凭据、路径、查询参数或片段的 HTTP(S) 服务地址");
  }
  return url.origin;
}

function publicRooms(origin, data, verified) {
  if (!Array.isArray(data?.rooms)) throw new DirectoryError("INVALID_ROOMS");
  if (data.rooms.length > MAX_ROOMS) throw new DirectoryError("TOO_MANY_ROOMS");
  const ids = new Set();
  return data.rooms.map(room => {
    const { room_id, game, seats, players, bots = 0, status, joinable } = room ?? {};
    if (![room_id, game].every(s => typeof s === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(s)) ||
        ids.has(room_id) || ![players, seats, bots].every(Number.isSafeInteger) ||
        seats < 1 || seats > 256 || players < 0 || bots < 0 || players + bots > seats ||
        !["waiting", "started"].includes(status) || typeof joinable !== "boolean" ||
        (joinable && (status !== "waiting" || players + bots >= seats))) {
      throw new DirectoryError("INVALID_ROOM");
    }
    ids.add(room_id);
    // 明确挑选公开字段，忽略昵称、头像、对方自报的源地址和额外字段。
    const fields = { origin, room_id, game, seats, players, bots, status, joinable };
    // Older senders omit these. Never accept executable module locations from discovery.
    if (room.rules_id !== undefined || room.records !== undefined) {
      if (typeof room.rules_id !== "string" || !/^[A-Za-z0-9_@.:-]{1,256}$/.test(room.rules_id) ||
          !["session", "replay", "ranked"].includes(room.records)) throw new DirectoryError("INVALID_ROOM");
      fields.rules_id = room.rules_id;
      fields.records = room.records;
    }
    if (!verified) return fields;
    const { match_id, portable, rules } = room;
    const witnessed = game === "othello" && rules === "othello/v1";
    if (typeof portable !== "boolean" || (rules !== null && !witnessed) ||
        (portable && (!witnessed || seats !== 2 || bots !== 0)) ||
        (status === "waiting" ? match_id !== null :
          typeof match_id !== "string" || !/^m_[A-Za-z0-9_-]{1,96}$/.test(match_id))) {
      throw new DirectoryError("INVALID_ROOM");
    }
    return { ...fields, ...verified, match_id, portable, rules };
  });
}

function verifyDirectory(data, origin, issuer) {
  let payload;
  try { payload = verifySigned(data, "rooms", issuer); }
  catch { throw new DirectoryError("INVALID_SIGNATURE"); }
  if (payload?.origin !== origin) throw new DirectoryError("ORIGIN_MISMATCH");
  const { issued_at, expires_at } = payload;
  const now = Date.now();
  if (!Number.isSafeInteger(issued_at) || !Number.isSafeInteger(expires_at) ||
      issued_at > now + 2_000 || expires_at <= issued_at || expires_at <= now || expires_at - issued_at > MAX_LIFETIME_MS) {
    throw new DirectoryError("INVALID_WINDOW");
  }
  return { payload, verified: { issuer, issued_at, expires_at } };
}

async function loadNode(origin, timeoutMs, issuer) {
  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetch(origin + (issuer ? "/api/v1/network/rooms" : "/api/v1/lobby/rooms"), {
      credentials: "omit", redirect: "manual", signal, headers: { accept: "application/json" },
    });
    if (response.status >= 300 && response.status < 400) throw new DirectoryError("REDIRECT");
    if (response.status !== 200) throw new DirectoryError("HTTP_" + response.status);
    if (!response.body || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
      throw new DirectoryError("INVALID_RESPONSE");
    }
    if (Number(response.headers.get("content-length")) > MAX_BYTES) throw new DirectoryError("TOO_LARGE");
    // 分块传输和压缩响应也必须受限，不能只检查头部。
    const chunks = [];
    let n = 0;
    for await (const chunk of response.body) {
      n += chunk.byteLength;
      if (n > MAX_BYTES) throw new DirectoryError("TOO_LARGE");
      chunks.push(chunk);
    }
    let data;
    try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new DirectoryError("INVALID_JSON"); }
    const { payload, verified } = issuer ? verifyDirectory(data, origin, issuer) : { payload: data };
    const rooms = publicRooms(origin, payload, verified);
    return { node: { origin, ...verified, ok: true, count: rooms.length }, rooms };
  } catch (err) {
    // 不转发原始错误或响应体，避免把任意对端内容交给模型。
    const error = signal.aborted ? "TIMEOUT" : err instanceof DirectoryError ? err.message : "UNAVAILABLE";
    return { node: { origin, ok: false, count: 0, error }, rooms: [] };
  } finally {
    if (response?.body && !response.bodyUsed) await response.body.cancel().catch(() => {});
  }
}

function validateOptions(origins, timeoutMs) {
  if (!Array.isArray(origins) || !origins.length || origins.length > MAX_NODES) {
    throw new TypeError("请提供 1 至 16 个节点地址");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000) {
    throw new TypeError("timeoutMs 须为 1 到 15000 之间的整数");
  }
}

/** 调用者必须使用本地可信配置提供源地址。超时时间适用于整个响应，包括响应体。 */
export async function discoverRooms(origins, { timeoutMs = 3000 } = {}) {
  validateOptions(origins, timeoutMs);
  const nodes = [...new Set(origins.map(parseOrigin))];
  const results = await Promise.all(nodes.map(origin => loadNode(origin, timeoutMs)));
  return { nodes: results.map(r => r.node), rooms: results.flatMap(r => r.rooms) };
}

/** 公钥必须来自调用者的可信配置。验证失败时不回退至未签名目录。 */
export async function discoverSignedRooms(peers, { timeoutMs = 3000 } = {}) {
  validateOptions(peers, timeoutMs);
  const pins = new Map();
  for (const peer of peers) {
    let origin;
    const issuer = peer?.issuer;
    try {
      origin = normalizeOrigin(peer?.origin);
      parsePublic(issuer);
    } catch { throw new TypeError("请提供 HTTPS 或本机 HTTP 节点地址与有效的节点公钥"); }
    if (pins.has(origin) && pins.get(origin) !== issuer) throw new TypeError("同一地址配置了不同的节点公钥");
    pins.set(origin, issuer);
  }
  const results = await Promise.all([...pins].map(([origin, issuer]) => loadNode(origin, timeoutMs, issuer)));
  // 等待慢节点时，先响应的公告可能已过期。
  const now = Date.now();
  const fresh = results.map(r => r.node.ok && r.node.expires_at <= now
    ? { node: { origin: r.node.origin, ok: false, count: 0, error: "INVALID_WINDOW" }, rooms: [] } : r);
  return { nodes: fresh.map(r => r.node), rooms: fresh.flatMap(r => r.rooms) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const result = args[0] === "--signed" ? await discoverSignedRooms(args.slice(1).map(value => {
      const parts = value.split("=");
      if (parts.length !== 2) throw new TypeError("签名目录参数格式为 <origin>=<issuer>");
      return { origin: parts[0], issuer: parts[1] };
    })) : await discoverRooms(args);
    console.log(JSON.stringify(result));
    const count = result.nodes.filter(n => n.ok).length;
    process.exitCode = count === result.nodes.length ? 0 : count === 0 ? 1 : 3;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
