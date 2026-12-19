/**
 * 客户端只读房间目录。仅使用调用者预先指定的可信源，不接受对端推荐的服务器。
 * node src/network/room-directory.mjs http://127.0.0.1:8787 http://127.0.0.1:8788
 * 房间标识是 (origin, room_id)。每个源只返回自己的公开列表窗口。
 */
import { pathToFileURL } from "node:url";

const MAX_NODES = 16;
const MAX_BYTES = 512 * 1024;
const MAX_ROOMS = 64;

class DirectoryError extends Error {}

function parseOrigin(value) {
  const url = typeof value === "string" && URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol) ||
      url.username || url.password || url.href !== url.origin + "/") {
    throw new TypeError("请输入不带凭据、路径、查询参数或片段的 HTTP(S) 服务地址");
  }
  return url.origin;
}

function publicRooms(origin, data) {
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
    return { origin, room_id, game, seats, players, bots, status, joinable };
  });
}

async function loadNode(origin, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetch(origin + "/api/v1/lobby/rooms", {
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
    const rooms = publicRooms(origin, data);
    return { node: { origin, ok: true, count: rooms.length }, rooms };
  } catch (err) {
    // 不转发原始错误或响应体，避免把任意对端内容交给模型。
    const error = signal.aborted ? "TIMEOUT" : err instanceof DirectoryError ? err.message : "UNAVAILABLE";
    return { node: { origin, ok: false, count: 0, error }, rooms: [] };
  } finally {
    if (response?.body && !response.bodyUsed) await response.body.cancel().catch(() => {});
  }
}

/** 调用者必须使用本地可信配置提供源地址。超时时间适用于整个响应，包括响应体。 */
export async function discoverRooms(origins, { timeoutMs = 3000 } = {}) {
  if (!Array.isArray(origins) || !origins.length || origins.length > MAX_NODES) {
    throw new TypeError("请提供 1 至 16 个节点地址");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000) {
    throw new TypeError("timeoutMs 须为 1 到 15000 之间的整数");
  }
  const nodes = [...new Set(origins.map(parseOrigin))];
  const results = await Promise.all(nodes.map(origin => loadNode(origin, timeoutMs)));
  return { nodes: results.map(r => r.node), rooms: results.flatMap(r => r.rooms) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await discoverRooms(process.argv.slice(2));
    console.log(JSON.stringify(result));
    const count = result.nodes.filter(n => n.ok).length;
    process.exitCode = count === result.nodes.length ? 0 : count === 0 ? 1 : 3;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
