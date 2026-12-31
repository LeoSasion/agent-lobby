import type { GamePlugin } from "./types.ts";

export const coreEvents = new Set(["match_started", "phase_started", "acted", "timed_out", "match_ended", "match_failed"]);

const gameId = /^[a-z][a-z0-9_-]{0,63}$/;
export const version = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/;
export const required = ["init", "phase", "round", "activeSeats", "legalActions", "validate",
  "apply", "viewOf", "timeoutAction", "isTerminal", "scores"] as const;
export const optional = ["initialEvents", "actionVisibility", "placements", "seatAlive"] as const;

export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error("Game catalog: " + message);
}

export function checkId(id: unknown): asserts id is string {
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
