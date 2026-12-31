import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { verify } from "./verify.mjs";
import { writeProject } from "./write-project.mjs";

const usage = "npm run pack:game -- <games.json> <game-id> <new-directory> [--seed N] [--seats N]";
const json = value => JSON.stringify(value, null, 2) + "\n";

async function pack([manifest, id, target, ...options]) {
  if (!manifest || !id || !target?.trim() || target.startsWith("--")) {
    return { ok: false, stage: "arguments", issue: "usage", usage };
  }
  const directory = resolve(target);
  // Fail fast for existing paths. writeProject also claims the final name atomically.
  if (lstatSync(directory, { throwIfNoEntry: false })) {
    return { ok: false, stage: "output", issue: "destination_exists" };
  }
  let pkg;
  const report = await verify([manifest, id, ...options], result => { pkg = result; });
  if (!report.ok) return report.stage === "arguments" ? { ...report, usage } : report;
  const { source, version } = pkg;
  const sha256 = createHash("sha256").update(source).digest("hex");
  if (report.rules_id !== id + "@" + version + ":" + sha256) {
    return { ok: false, stage: "output", issue: "source_mismatch" };
  }
  // Deliberately construct a new manifest. Listing and retention options stay at the station.
  const file = id + ".mjs";
  const entry = { id, module: "./" + file, version, sha256 };
  writeProject(directory, [
    [file, source],
    ["games.json", json({ games: [entry] })],
    ["verification.json", json(report)],
  ]);
  return { ok: true, id, version, sha256, rules_id: report.rules_id };
}

const result = await pack(process.argv.slice(2)).catch(error => ({
  ok: false, stage: "output", issue: error.code === "EEXIST" ? "destination_exists" : "write_failed",
}));
process.stdout.write(json(result));
if (!result.ok) process.exitCode = result.stage === "arguments" ? 2 : 1;
