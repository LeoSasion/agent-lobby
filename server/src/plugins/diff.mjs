import { isDeepStrictEqual } from "node:util";
import { loadCatalog } from "./catalog.ts";

const usage = "npm run diff:games -- <current-games.json> <candidate-games.json>";

async function snapshot(path) {
  const pins = new Map();
  const catalog = await loadCatalog(path, (id, _, pinned) => pins.set(id, pinned));
  return new Map(catalog.map(({ game, rulesId, records, warmup, display }) => {
    const id = game.meta.id;
    return [id, { id, rules_id: rulesId, records, warmup, sha256_pinned: pins.get(id) ?? null, display: display ?? {} }];
  }));
}

export async function diffCatalogs(args) {
  if (args.length !== 2 || args.some(path => !path.trim())) {
    return { ok: false, stage: "arguments", issue: "usage", usage };
  }
  const before = await snapshot(args[0]).catch(() => null);
  if (!before) return { ok: false, stage: "current", issue: "check_catalog" };
  const after = await snapshot(args[1]).catch(() => null);
  if (!after) return { ok: false, stage: "candidate", issue: "check_catalog" };
  const added = [], removed = [], changed = [], unchanged = [];
  for (const [id, prev] of before) {
    const next = after.get(id);
    if (!next) { removed.push(prev); continue; }
    const fields = Object.keys(prev).filter(key => !isDeepStrictEqual(prev[key], next[key]));
    if (fields.length) changed.push({ id, fields, before: prev, after: next });
    else unchanged.push(id);
  }
  for (const [id, next] of after) if (!before.has(id)) added.push(next);
  return {
    ok: true, before_order: [...before.keys()], after_order: [...after.keys()],
    added, removed, changed, unchanged,
  };
}

if (import.meta.main) {
  const result = await diffCatalogs(process.argv.slice(2));
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = result.stage === "arguments" ? 2 : 1;
}
