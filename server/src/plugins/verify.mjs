import { parseArgs } from "node:util";
import { loadCatalogEntry } from "./catalog.ts";
import { runTrial } from "./isolated.ts";

const usage = "npm run verify:game -- <games.json> <game-id> [--seed N] [--seats N]";
function number(text) {
  return /^(0|[1-9][0-9]*)$/.test(text) ? Number(text) : NaN;
}

export async function verify(args, onSuccess) {
  let input;
  try {
    input = parseArgs({ args, allowPositionals: true, options: { seed: { type: "string" }, seats: { type: "string" } } });
  } catch {
    return { ok: false, stage: "arguments", issue: "usage", usage };
  }
  if (input.positionals.length !== 2) return { ok: false, stage: "arguments", issue: "usage", usage };
  const [path, id] = input.positionals;
  const seed = number(input.values.seed ?? "1");
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) {
    return { ok: false, stage: "arguments", issue: "invalid_seed", min: 0, max: 0xffffffff };
  }
  let entry, original;
  try { entry = await loadCatalogEntry(path, id, bytes => { original = bytes; }); }
  catch { return { ok: false, stage: "catalog", issue: "check_catalog", hint: "请先运行 npm run check:games -- <games.json>" }; }
  if (entry?.source !== "installed") return { ok: false, stage: "catalog", issue: "installed_game_required" };
  const { game, rulesId, createBot } = entry;
  const { minSeats: min, maxSeats: max } = game.meta;
  const seats = input.values.seats === undefined ? min : number(input.values.seats);
  if (!Number.isSafeInteger(seats) || seats < min || seats > max) {
    return { ok: false, stage: "arguments", issue: "invalid_seats", min, max };
  }
  const trials = [];
  for (const mode of createBot ? ["defaults", "bots"] : ["defaults"]) {
    try { trials.push(await runTrial(game, { mode, seats, seed })); }
    catch { trials.push({ ok: false, mode, stage: "worker", issue: "worker_stopped" }); }
  }
  const report = { ok: trials.every(t => t.ok), id, rules_id: rulesId, seed, seats, trials };
  if (report.ok) onSuccess?.({ source: original, version: entry.version });
  return report;
}

if (import.meta.main) {
  const report = await verify(process.argv.slice(2));
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = report.stage === "arguments" ? 2 : 1;
}
