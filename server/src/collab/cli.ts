/** A local signing identity can host a coordinator or call one on another machine. */
import { createReadStream } from "node:fs";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { nodeKey } from "../network/node-key.ts";
import { parsePublic, publicId } from "../network/signatures.ts";
import { call, listen, RpcError } from "./transport.ts";

const help = `npm run collab -- <command> ...
  init  <dir>
  serve <dir> [--host 127.0.0.1] [--port 8790] [--cert file --key file]
  work  <dir> <policy.json> [--watch] [--ca file]
  call  <dir> <origin> <serverId> [file|-] [--ca file]
初始化请使用独立的私有目录。跨机使用 HTTPS。调用默认从标准输入读取一个 JSON 对象。`;

class CliError extends Error {}

async function identity(dir: string, init: boolean) {
  if (init) await mkdir(dir, { recursive: true, mode: 0o700 });
  const folder = await lstat(dir);
  if (!folder.isDirectory() || (process.platform !== "win32" && (folder.mode & 0o077))) {
    throw new CliError("PRIVATE_DIRECTORY_REQUIRED");
  }
  const file = join(dir, "node.pem");
  const pin = join(dir, "node.id");
  // Never generate a replacement after a partial loss of identity or database files.
  if (init && (await readdir(dir)).length === 0) {
    const key = await nodeKey(file);
    await writeFile(pin, publicId(key) + "\n", { flag: "wx", mode: 0o600 });
    return key;
  }
  const pem = await lstat(file).catch(() => { throw new CliError("IDENTITY_REQUIRED"); });
  if (!pem.isFile() || (process.platform !== "win32" && (pem.mode & 0o077))) {
    throw new CliError("PRIVATE_KEY_REQUIRED");
  }
  try {
    const expected = (await readFile(pin, "utf8")).trim();
    parsePublic(expected);
    return await nodeKey(file, expected);
  } catch {
    throw new CliError("INVALID_IDENTITY");
  }
}

async function request(file = "-") {
  const source = file === "-" ? process.stdin : createReadStream(file);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of source) {
    size += chunk.length;
    if (size > 63 * 1024) throw new CliError("REQUEST_TOO_LARGE");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch { /* Do not echo request content. */ }
  throw new CliError("INVALID_JSON_OBJECT");
}

async function main(args: string[]) {
  if (args[0] === "--help" || args[0] === "-h") return console.log(help);
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      host: { type: "string" }, port: { type: "string" }, cert: { type: "string" },
      key: { type: "string" }, watch: { type: "boolean" }, ca: { type: "string" },
    },
  });
  const [command, dir, origin, serverId, file] = positionals;
  const flags = Object.keys(values);
  if (!dir) throw new CliError("USAGE");
  if (command === "init" && positionals.length === 2 && !flags.length) {
    return console.log(JSON.stringify({ id: publicId(await identity(dir, true)) }));
  }
  const policyPath = positionals[2];
  if (command === "work" && policyPath && policyPath !== "-" && positionals.length === 3 &&
      flags.every(k => k === "ca" || k === "watch")) {
    const key = await identity(dir, false);
    const ca = values.ca ? await readFile(values.ca) : undefined;
    const policy = await request(policyPath);
    const { runWorker } = await import("./runner.ts");
    const stop = new AbortController();
    process.once("SIGINT", () => stop.abort());
    process.once("SIGTERM", () => stop.abort());
    const stats = await runWorker(join(dir, "worker.sqlite"), key, policy, {
      ca, watch: values.watch, signal: stop.signal,
      report: event => console.error(JSON.stringify(event)),
    });
    console.log(JSON.stringify(stats));
    if (stats.failed) process.exitCode = 1;
    return;
  }
  if (command === "call" && origin && serverId && positionals.length <= 5 && flags.every(k => k === "ca")) {
    const key = await identity(dir, false);
    const ca = values.ca ? await readFile(values.ca) : undefined;
    const result = await call(key, origin, serverId, await request(file), { ca });
    return console.log(JSON.stringify(result));
  }
  const port = values.port ?? "8790";
  if (command !== "serve" || values.watch !== undefined || positionals.length !== 2 || values.ca !== undefined ||
      !/^\d{1,5}$/.test(port) || Number(port) > 65535 ||
      ((values.cert !== undefined || values.key !== undefined) && !(values.cert && values.key))) {
    throw new CliError("USAGE");
  }
  const key = await identity(dir, false);
  const tls = values.cert && values.key
    ? { cert: await readFile(values.cert), key: await readFile(values.key) } : undefined;
  const { Coordinator } = await import("./coordinator.ts");
  const coordinator = new Coordinator(join(dir, "tasks.sqlite"), key);
  try {
    const server = await listen(key, (actor, body) => coordinator.handle(actor, body), {
      host: values.host ?? "127.0.0.1", port: Number(port), tls,
    });
    const stopped = new Promise<void>(resolve => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
    console.log(JSON.stringify({ id: publicId(key), origin: server.origin }));
    await stopped;
    await server.close();
  } finally {
    coordinator.close();
  }
}

process.umask(0o077);
try {
  await main(process.argv.slice(2));
} catch (error) {
  const code = error instanceof CliError || (error instanceof RpcError && /^[A-Z0-9_]{1,64}$/.test(error.message))
    ? error.message : "COLLAB_OPERATION_FAILED";
  console.error(JSON.stringify({ error: code }));
  if (code === "USAGE") console.error(help);
  process.exitCode = 1;
}
