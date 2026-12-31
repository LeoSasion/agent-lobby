import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { builtinGame, builtinIds } from "./builtins.ts";
import type { GamePlugin, ListedGame, Records } from "./types.ts";

const gameId = /^[a-z][a-z0-9_-]{0,63}$/;
const version = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/;
const required = ["init", "phase", "round", "activeSeats", "legalActions", "validate",
  "apply", "viewOf", "timeoutAction", "isTerminal", "scores"] as const;
const optional = ["initialEvents", "actionVisibility", "placements", "seatAlive"] as const;

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error("Game catalog: " + message);
}

function object(value: unknown, keys: string[], where: string): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value), where + " must be an object");
  for (const k of Object.keys(value)) check(keys.includes(k), where + " unknown option " + k);
}

function checkId(id: unknown): asserts id is string {
  check(typeof id === "string" && gameId.test(id) && !Object.hasOwn(Object.prototype, id),
    "invalid game id " + String(id));
}

export function validatePlugin(p: GamePlugin, id: string): void {
  checkId(id);
  check(p?.apiVersion === 1, id + " requires plugin apiVersion 1");
  check(typeof p.author === "string" && p.author.trim() && p.author.length <= 128, id + " invalid author");
  check(typeof p.version === "string" && p.version.length <= 64 && version.test(p.version), id + " invalid version");
  const g = p.game;
  const m = g?.meta;
  check(m?.id === id, id + " does not match plugin id");
  check(typeof m.name === "string" && m.name.trim() && m.name.length <= 128, id + " invalid name");
  check(Number.isSafeInteger(m.minSeats) && Number.isSafeInteger(m.maxSeats) &&
    1 <= m.minSeats && m.minSeats <= m.maxSeats && m.maxSeats <= 256, id + " invalid seats");
  check(Number.isSafeInteger(m.defaultTimeoutMs) && m.defaultTimeoutMs > 0 &&
    m.defaultTimeoutMs <= 2_147_483_647, id + " invalid timeout");
  for (const key of required) check(typeof g[key] === "function", id + " missing " + key);
  for (const key of optional) check(g[key] === undefined || typeof g[key] === "function", id + " invalid " + key);
  if (p.minPhaseMs !== undefined) {
    check(Number.isSafeInteger(p.minPhaseMs) && p.minPhaseMs >= 0 && p.minPhaseMs <= 300_000,
      id + " invalid minPhaseMs");
  }
  if (p.factions !== undefined) {
    const f = p.factions;
    check(typeof f?.role === "string" && typeof f.label === "string" && f.headlines &&
      typeof f.headlines === "object" && Object.values(f.headlines).every(h => typeof h === "string"),
      id + " invalid faction metadata");
  }
  check(p.createBot === undefined || typeof p.createBot === "function", id + " invalid createBot");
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
    check(builtinIds.includes(id), "unknown built-in " + id);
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

/** Only the local operator selects executable code. These are trusted Node modules, not a sandbox. */
export async function loadCatalog(filename?: string): Promise<ListedGame[]> {
  const legacy = filename === undefined;
  const root = legacy ? "" : await realpath(dirname(resolve(filename)));
  const config: unknown = legacy
    ? { games: builtinIds.map(id => ({ id, records: "ranked", warmup: true })) }
    : JSON.parse(await readFile(filename, "utf8"));
  object(config, ["games"], "catalog");
  check(Array.isArray(config.games), "expected a games array");
  const seen = new Set<string>();
  const entries = config.games.map(value => entry(value, seen));
  const games: ListedGame[] = [];
  for (const { id, file, pin, sha256, records, warmup, display } of entries) {
    let plugin: GamePlugin;
    let rulesId: string;
    if (file === undefined) {
      plugin = builtinGame(id)!;
      validatePlugin(plugin, id);
      // Existing 1.0.0 match snapshots and Elo tables use unversioned keys.
      rulesId = plugin.version === "1.0.0" ? id : id + "@" + plugin.version;
    } else {
      const path = await realpath(resolve(root, file));
      const rel = relative(root, path);
      check(!isAbsolute(rel) && rel.split(sep)[0] !== ".." && extname(path) === ".mjs",
        id + " module outside catalog directory");
      const bytes = await readFile(path);
      const digest = createHash("sha256").update(bytes).digest("hex");
      check(sha256 === undefined || digest === sha256, id + " sha256 mismatch");
      // Load the bytes that were checked, not a second read. Plugins must bundle their
      // rules in this file. A data URL has no base for unpinned sibling imports.
      try {
        plugin = (await import("data:text/javascript;base64," + bytes.toString("base64"))).default;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException)?.code;
        throw new Error("Game catalog: cannot load " + id + " as a standalone .mjs" + (code ? " (" + code + ")" : ""));
      }
      validatePlugin(plugin, id);
      check(plugin.version === pin, id + " version mismatch");
      rulesId = id + "@" + pin + ":" + digest;
    }
    check(!warmup || plugin.createBot, id + " warmup needs createBot");
    games.push({ ...plugin, source: file === undefined ? "builtin" : "installed", rulesId, records, warmup, display });
  }
  return games;
}
