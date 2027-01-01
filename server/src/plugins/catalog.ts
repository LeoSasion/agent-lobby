import { createHash } from "node:crypto";
import { open, readFile, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinGame, builtinIds, defaultIds } from "./builtins.ts";
import type { GamePlugin, ListedGame, Records } from "./types.ts";

import { check, checkId, validatePlugin, version } from "./contract.ts";
import { inspectPackage } from "./isolated.ts";
export { validatePlugin } from "./contract.ts";

function object(value: unknown, keys: string[], where: string): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value), where + " must be an object");
  for (const k of Object.keys(value)) check(keys.includes(k), where + " unknown option " + k);
}

function displayOf(value: unknown, id: string): ListedGame["display"] {
  if (value === undefined) return;
  object(value, ["summary", "fields", "phases"], id + " display");
  const text = (s: unknown) => typeof s === "string" && s.trim().length > 0;
  check(value.summary === undefined || text(value.summary), id + " invalid summary");
  for (const map of [value.fields, value.phases]) {
    if (map === undefined) continue;
    check(map && typeof map === "object" && !Array.isArray(map) && Object.values(map).every(text),
      id + " invalid display labels");
  }
  return value as ListedGame["display"];
}

function entry(value: unknown, seen: Set<string>) {
  object(value, ["id", "module", "version", "sha256", "warmup", "records", "display"], "game");
  const { id, module: file, version: pin, sha256, warmup = false, records = "session" } = value;
  checkId(id);
  check(!seen.has(id), "duplicate id " + id);
  seen.add(id);
  check(typeof warmup === "boolean", id + " invalid warmup");
  check(records === "session" || records === "replay" || records === "ranked", id + " invalid records");
  if (file === undefined) {
    check(defaultIds.includes(id), "unknown built-in " + id);
    check(pin === undefined && sha256 === undefined, id + " built-in cannot override source");
  } else {
    check(!builtinIds.includes(id), id + " is reserved for a built-in");
    check(typeof file === "string" && file.startsWith("./") && extname(file) === ".mjs" &&
      !file.includes("\\") && !file.split("/").includes(".."), id + " expected a relative ./file.mjs");
    check(typeof pin === "string" && version.test(pin), id + " requires a pinned version");
    check(sha256 === undefined || (typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256)),
      id + " invalid sha256");
  }
  return { id, file, pin, sha256, warmup, records: records as Records, display: displayOf(value.display, id) };
}

/** Limit reads from local packages before hashing. Never re-open a package for a match. */
async function readPackage(path: string): Promise<Buffer> {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    check(stat.isFile() && stat.size > 0 && stat.size <= 1024 * 1024, "expected a regular .mjs of at most 1 MiB");
    const bytes = Buffer.alloc(stat.size + 1);
    let n = 0;
    while (n < bytes.length) {
      const { bytesRead } = await file.read(bytes, n, bytes.length - n, null);
      if (!bytesRead) break;
      n += bytesRead;
    }
    check(n === stat.size, "package size changed during read");
    return bytes.subarray(0, n);
  } finally {
    await file.close();
  }
}

type Capture = (id: string, bytes: Buffer, pinned: boolean) => void;

// 按 ID 上架时从随站交付的单游戏清单取得模块位置和版本。记录方式、暖场和文案仍由本站决定。
async function shippedPackage(id: string) {
  const root = await realpath(fileURLToPath(new URL(`../../games/${id}/`, import.meta.url)));
  const manifest = JSON.parse(await readFile(resolve(root, "games.json"), "utf8"));
  const pkg = entry(manifest.games?.[0], new Set());
  check(manifest.games.length === 1 && pkg.id === id && pkg.file && pkg.sha256, "invalid shipped package " + id);
  return { root, file: pkg.file, pin: pkg.pin, sha256: pkg.sha256 };
}

export async function loadCatalog(filename?: string, capture?: Capture): Promise<ListedGame[]> {
  return readCatalog(filename, undefined, capture);
}

/** Check the manifest structure, but only execute the requested developer package. */
export async function loadCatalogEntry(
  filename: string, id: string, capture?: (bytes: Buffer) => void,
): Promise<ListedGame | undefined> {
  checkId(id);
  const [selected] = await readCatalog(filename, id, capture && ((_, bytes) => capture(bytes)));
  return selected;
}

async function readCatalog(
  filename?: string, selected?: string, capture?: Capture,
): Promise<ListedGame[]> {
  const legacy = filename === undefined;
  // Resolve the station directory once. A switched directory symlink must
  // never pair the manifest of one release with another release's modules.
  const root = legacy ? "" : await realpath(dirname(resolve(filename)));
  const config: unknown = legacy
    ? { games: defaultIds.map(id => ({ id, records: "ranked", warmup: true })) }
    : JSON.parse(await readFile(resolve(root, basename(filename)), "utf8"));
  object(config, ["games"], "catalog");
  check(Array.isArray(config.games), "expected a games array");
  const seen = new Set<string>();
  const entries = config.games.map(value => entry(value, seen));
  const games: ListedGame[] = [];
  for (const item of entries) {
    const { id, records, warmup, display } = item;
    if (selected !== undefined && selected !== id) continue;
    let plugin: GamePlugin;
    let rulesId: string;
    const builtin = builtinIds.includes(id);
    if (builtin) {
      plugin = builtinGame(id)!;
      validatePlugin(plugin, id);
      // Existing 1.0.0 match snapshots and Elo tables use unversioned keys.
      rulesId = plugin.version === "1.0.0" ? id : id + "@" + plugin.version;
    } else {
      const { root: base, file, pin, sha256 } = item.file === undefined
        ? await shippedPackage(id) : { ...item, root, file: item.file };
      const path = await realpath(resolve(base, file));
      const rel = relative(base, path);
      check(!isAbsolute(rel) && rel.split(sep)[0] !== ".." && extname(path) === ".mjs",
        id + " module outside catalog directory");
      const bytes = await readPackage(path);
      const digest = createHash("sha256").update(bytes).digest("hex");
      check(sha256 === undefined || digest === sha256, id + " sha256 mismatch");
      plugin = await inspectPackage({ id, source: new TextDecoder("utf-8", { fatal: true }).decode(bytes) });
      validatePlugin(plugin, id);
      check(plugin.version === pin, id + " version mismatch");
      rulesId = id + "@" + pin + ":" + digest;
      // Offline delivery uses exactly the inspected bytes, including a BOM or CRLF.
      capture?.(id, bytes, sha256 !== undefined);
    }
    check(!warmup || plugin.createBot, id + " warmup needs createBot");
    games.push({ ...plugin, source: builtin ? "builtin" : "installed", rulesId, records, warmup, display });
  }
  return games;
}
