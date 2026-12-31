import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { diffCatalogs } from "./diff.mjs";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "arena-diff-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manifest = async (name, games) => {
    const path = join(dir, name + ".json");
    await writeFile(path, JSON.stringify({ games }));
    return path;
  };
  return { dir, manifest };
}

test("station changes are compared by id with normalized defaults, display labels and actual order", async t => {
  const { dir, manifest } = await fixture(t);
  const current = await manifest("a", [
    { id: "dilemma", display: { fields: { a: "甲", b: "乙" } } },
    { id: "othello", records: "ranked", warmup: true },
    { id: "gomoku" },
  ]);
  const candidate = await manifest("b", [
    { id: "othello", records: "replay", display: { summary: "黑白棋" } },
    { id: "dilemma", records: "session", display: { fields: { b: "乙", a: "甲" } }, warmup: false },
    { id: "auction" },
  ]);
  const report = await diffCatalogs([current, candidate]);
  assert.equal(report.ok, true);
  assert.deepEqual(report.before_order, ["dilemma", "othello", "gomoku"]);
  assert.deepEqual(report.after_order, ["othello", "dilemma", "auction"]);
  assert.deepEqual(report.unchanged, ["dilemma"]);
  assert.deepEqual(report.added.map(x => x.id), ["auction"]);
  assert.deepEqual(report.removed.map(x => x.id), ["gomoku"]);
  assert.deepEqual(report.changed.map(x => [x.id, x.fields]), [["othello", ["records", "warmup", "display"]]]);
  assert.equal(report.changed[0].after.sha256_pinned, null);
  const empty = await manifest("none", []);
  const off = await diffCatalogs([current, empty]);
  assert.deepEqual(off.removed.map(x => x.id), report.before_order);
  assert.deepEqual((await readdir(dir)).sort(), ["a.json", "b.json", "none.json"]);
});

test("a changed file with the same version gets a new rules_id; pinning the original does not", async t => {
  const { dir, manifest } = await fixture(t);
  const original = await readFile(new URL("../../examples/star-race.mjs", import.meta.url));
  const sha256 = createHash("sha256").update(original).digest("hex");
  const race = { id: "star_race", version: "1.0.0", module: "./a.mjs" };
  await writeFile(join(dir, "a.mjs"), original);
  await writeFile(join(dir, "b.mjs"), Buffer.concat([original, Buffer.from("\n// revision\n")]));
  const current = await manifest("a", [race]);
  const pinned = await manifest("pin", [{ ...race, sha256 }]);
  const updated = await manifest("b", [{ ...race, module: "./b.mjs" }]);
  const pinOnly = await diffCatalogs([current, pinned]);
  assert.deepEqual(pinOnly.changed[0].fields, ["sha256_pinned"]);
  assert.equal(pinOnly.changed[0].after.sha256_pinned, true);
  const update = await diffCatalogs([current, updated]);
  assert.deepEqual(update.changed[0].fields, ["rules_id"]);
  assert.notEqual(update.changed[0].before.rules_id, update.changed[0].after.rules_id);
  assert.equal(update.changed[0].before.rules_id, "star_race@1.0.0:" + sha256);
});

test("invalid catalogs stop the comparison without falling back to builtin games or echoing input", async t => {
  const { manifest } = await fixture(t);
  const valid = await manifest("a", []);
  const invalid = await manifest("b", [{ id: "othello", unknown: "private-value" }]);
  for (const [args, stage] of [[[valid], "arguments"], [[valid, invalid], "candidate"], [[invalid, valid], "current"]]) {
    const report = await diffCatalogs(args);
    assert.equal(report.ok, false);
    assert.equal(report.stage, stage);
    assert.doesNotMatch(JSON.stringify(report), /private-value/);
    assert.ok(!("added" in report));
  }
});
