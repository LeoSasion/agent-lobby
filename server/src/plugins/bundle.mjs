import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { loadCatalog } from "./catalog.ts";
import { writeProject } from "./write-project.mjs";

const usage = "npm run bundle:games -- <station-games.json> <new-directory>";
const json = value => JSON.stringify(value, null, 2) + "\n";

async function bundle([manifest, target, ...extra]) {
  if (!manifest?.trim() || !target?.trim() || extra.length || target.startsWith("--")) {
    return { ok: false, stage: "arguments", issue: "usage", usage };
  }
  const directory = resolve(target);
  if (lstatSync(directory, { throwIfNoEntry: false })) {
    return { ok: false, stage: "output", issue: "destination_exists" };
  }

  const modules = new Map();
  let catalog;
  try {
    catalog = await loadCatalog(manifest, (id, bytes) => modules.set(id, bytes));
  } catch {
    return { ok: false, stage: "catalog", issue: "check_catalog" };
  }
  // Build only from approved fields and the exact bytes the loader inspected.
  // Never copy the source directory, which can also hold credentials and state.
  const files = [];
  const games = [];
  const summary = [];
  for (const { game, source, version, rulesId, records, warmup, display } of catalog) {
    const id = game.meta.id;
    const entry = { id, records, warmup, display };
    if (source === "installed") {
      const bytes = modules.get(id);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (rulesId !== id + "@" + version + ":" + sha256) {
        return { ok: false, stage: "output", issue: "source_mismatch" };
      }
      const name = id + ".mjs";
      files.push([name, bytes]);
      Object.assign(entry, { module: "./" + name, version, sha256 });
    }
    games.push(entry);
    summary.push({ id, rules_id: rulesId });
  }
  files.push(["games.json", json({ games })]);
  writeProject(directory, files);
  return { ok: true, games: summary };
}

const result = await bundle(process.argv.slice(2)).catch(error => ({
  ok: false, stage: "output", issue: error.code === "EEXIST" ? "destination_exists" : "write_failed",
}));
process.stdout.write(json(result));
if (!result.ok) process.exitCode = result.stage === "arguments" ? 2 : 1;
