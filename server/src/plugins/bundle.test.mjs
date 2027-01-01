import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadCatalog } from "./catalog.ts";

const cli = fileURLToPath(new URL("./bundle.mjs", import.meta.url));
const run = promisify(execFile);
const example = await readFile(new URL("../../examples/star-race.mjs", import.meta.url), "utf8");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

async function station(t, games) {
  const dir = await mkdtemp(join(tmpdir(), "arena-bundle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const src = join(dir, "station");
  await mkdir(src);
  await writeFile(join(src, "list.json"), JSON.stringify({ games }));
  async function bundle(args, status = 0) {
    const result = await run(process.execPath, ["--experimental-strip-types", cli, "station/list.json", ...args],
      { cwd: dir, timeout: 165000 }).then(r => ({ ...r, code: 0 }), error => error);
    assert.equal(result.code, status, result.stderr + result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, status === 0);
    return report;
  }
  return { dir, src, bundle };
}

test("a station snapshot preserves ordered listings and pins only the selected rule files", async t => {
  const race = Buffer.from("\uFEFF" + example.replace(/\r?\n/g, "\r\n"));
  const second = Buffer.from(example.replace('"star_race"', '"second"'));
  const display = { summary: "轮流前进", fields: { position: "位置" }, phases: { flight: "航行中" } };
  const { dir, src, bundle } = await station(t, [
    { id: "star_race", module: "./local.mjs", version: "1.0.0", records: "ranked", warmup: true, display },
    { id: "othello", records: "replay" },
    { id: "second", module: "./nested/local.mjs", version: "1.0.0", sha256: digest(second) },
    { id: "dilemma" },
  ]);
  await mkdir(join(src, "nested"));
  await writeFile(join(src, "local.mjs"), race);
  await writeFile(join(src, "nested/local.mjs"), second);
  await writeFile(join(src, "state.json"), "station-only");
  const report = await bundle(["游戏 副本"]);
  const out = join(dir, "游戏 副本");
  assert.deepEqual((await readdir(out)).sort(), ["dilemma.mjs", "games.json", "second.mjs", "star_race.mjs"]);
  await writeFile(join(src, "local.mjs"), "changed");
  await rm(join(src, "nested/local.mjs"));
  const manifest = join(out, "games.json");
  const { games } = JSON.parse(await readFile(manifest, "utf8"));
  const dilemma = await readFile(new URL("../../games/dilemma/dilemma.mjs", import.meta.url));
  for (const [entry, id, bytes] of [[games[0], "star_race", race], [games[2], "second", second], [games[3], "dilemma", dilemma]]) {
    assert.equal(entry.module, "./" + id + ".mjs");
    assert.equal(entry.sha256, digest(bytes));
    assert.deepEqual(await readFile(join(out, id + ".mjs")), bytes);
  }
  const loaded = await loadCatalog(manifest);
  assert.deepEqual(loaded.map(g => [g.game.meta.id, g.records, g.warmup, g.display]), [
    ["star_race", "ranked", true, display], ["othello", "replay", false, undefined],
    ["second", "session", false, undefined], ["dilemma", "session", false, undefined],
  ]);
  assert.deepEqual(report.games.map(g => [g.id, g.rules_id]), loaded.map(g => [g.game.meta.id, g.rulesId]));
});

test("an explicitly empty station stays empty and a missing destination is a usage error", async t => {
  const { dir, bundle } = await station(t, []);
  await bundle([], 2);
  assert.deepEqual((await bundle(["out"])).games, []);
  assert.deepEqual(await readdir(join(dir, "out")), ["games.json"]);
  assert.deepEqual(await loadCatalog(join(dir, "out/games.json")), []);
});

test("a failed digest check or an escaping module symlink leaves no partial output", async t => {
  const { dir, src, bundle } = await station(t, [
    { id: "othello" }, { id: "star_race", module: "./local.mjs", version: "1.0.0", sha256: digest(example) },
  ]);
  const path = join(src, "local.mjs");
  await writeFile(path, example + " ");
  await bundle(["bad-pin"], 1);
  await rm(path);
  await writeFile(join(dir, "outside.mjs"), example);
  await symlink(join(dir, "outside.mjs"), path);
  await bundle(["escaped"], 1);
  assert.deepEqual((await readdir(dir)).sort(), ["outside.mjs", "station"]);
});

test("existing outputs and final symlinks are never reused", async t => {
  const { dir, bundle } = await station(t, []);
  const empty = join(dir, "empty"), link = join(dir, "link");
  await mkdir(empty);
  await symlink(empty, link, "dir");
  for (const target of ["empty", "link", "station", "station/list.json"]) await bundle([target], 1);
  assert.ok((await lstat(link)).isSymbolicLink());
  assert.deepEqual(await readdir(empty), []);
  assert.deepEqual(await readdir(join(dir, "station")), ["list.json"]);
  assert.equal(await readFile(join(dir, "station/list.json"), "utf8"), '{"games":[]}');
});
