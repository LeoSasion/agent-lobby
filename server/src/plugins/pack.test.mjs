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

const run = promisify(execFile);
const pack = fileURLToPath(new URL("./pack.mjs", import.meta.url));
const verify = fileURLToPath(new URL("./verify.mjs", import.meta.url));
const id = "star_race";
const flags = ["--seed", "42", "--seats", "2"];
const example = await readFile(new URL("../../examples/star-race.mjs", import.meta.url), "utf8");

async function fixture(t, source = example) {
  const dir = await mkdtemp(join(tmpdir(), "arena-pack-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Decoding for execution can strip a BOM. Distribution must keep the original bytes.
  const bytes = Buffer.from("\uFEFF" + source.replace(/\r?\n/g, "\r\n"));
  await writeFile(join(dir, "local.mjs"), bytes);
  await writeFile(join(dir, "station.json"), JSON.stringify({ games: [
    { id: "other", module: "./unrelated.mjs", version: "1.0.0" },
    { id, module: "./local.mjs", version: "1.0.0", warmup: true, records: "ranked", display: { summary: "station-only" } },
  ] }));
  const deliver = target => run(process.execPath, [pack, "station.json", id, target, ...flags], { cwd: dir, timeout: 165000 });
  return { dir, bytes, deliver };
}

test("the recipient can verify the exact package independently of its original station", async t => {
  const { dir, bytes, deliver } = await fixture(t);
  const out = join(dir, "交付 副本");
  await deliver(out);
  assert.deepEqual((await readdir(out)).sort(), ["games.json", id + ".mjs", "verification.json"]);
  const manifest = join(out, "games.json");
  const file = join(out, id + ".mjs");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  assert.deepEqual(await readFile(file), bytes);
  assert.deepEqual(JSON.parse(await readFile(manifest, "utf8")), {
    games: [{ id, module: "./" + id + ".mjs", version: "1.0.0", sha256 }],
  });
  const report = JSON.parse(await readFile(join(out, "verification.json"), "utf8"));
  assert.equal(report.ok, true);
  assert.equal(report.rules_id, id + "@1.0.0:" + sha256);
  assert.deepEqual(report.trials.map(trial => trial.mode), ["defaults", "bots"]);
  const { stdout } = await run(process.execPath, [verify, "games.json", id, ...flags], { cwd: out, timeout: 165000 });
  assert.deepEqual(report, JSON.parse(stdout));

  bytes[bytes.length - 1] = 0x20; // Replace the final newline with a space, leaving valid rules.
  await writeFile(file, bytes);
  await assert.rejects(loadCatalog(manifest), /sha256 mismatch/);
});

test("a failed trial leaves no output or private diagnostics", async t => {
  const bad = example.replace("init(seats) {", `
    initialEvents() {
      return [{ type: "deal", data: { hand: "private-payload" }, visibility: { seats: [1] } }];
    },
    init(seats) {`).replace("apply(state, seat, action) {", 'apply(state, seat, action) { throw new Error("hidden-exception");');
  const { dir, deliver } = await fixture(t, bad);
  await assert.rejects(deliver("out"), error => {
    assert.ok(error.code > 0);
    assert.doesNotMatch(error.stdout + error.stderr, /private-payload|hidden-exception/);
    return true;
  });
  assert.deepEqual((await readdir(dir)).sort(), ["local.mjs", "station.json"]);
});

test("packing never reuses files, empty or populated directories, or a final symlink", async t => {
  const { dir, deliver } = await fixture(t);
  const empty = join(dir, "empty");
  const used = join(dir, "used");
  const existing = join(used, "games.json");
  const link = join(dir, "link");
  await mkdir(empty);
  await mkdir(used);
  await writeFile(existing, "keep");
  await symlink(empty, link, "dir");
  for (const target of [empty, used, existing, link]) {
    await assert.rejects(deliver(target), error => error.code > 0);
  }
  assert.ok((await lstat(link)).isSymbolicLink());
  assert.deepEqual(await readdir(empty), []);
  assert.deepEqual(await readdir(used), ["games.json"]);
  assert.equal(await readFile(existing, "utf8"), "keep");
});
