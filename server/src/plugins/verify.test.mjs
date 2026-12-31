import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadCatalog } from "./catalog.ts";
import { runTrial } from "./isolated.ts";

const source = await readFile(new URL("../../examples/star-race.mjs", import.meta.url), "utf8");
const script = fileURLToPath(new URL("./verify.mjs", import.meta.url));
const id = "star_race";
async function fixture(t, code) {
  const dir = await mkdtemp(join(tmpdir(), "arena-developer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "catalog.json");
  await writeFile(join(dir, "game.mjs"), code);
  await writeFile(file, JSON.stringify({ games: [{ id, module: "./game.mjs", version: "1.0.0" }] }));
  return { dir, file };
}

async function cli(args, status = 0) {
  const result = await promisify(execFile)(process.execPath, [script, ...args], { timeout: 165000 })
    .then(r => ({ ...r, code: 0 }), error => error);
  assert.equal(result.code, status, result.stderr + result.stdout);
  assert.doesNotMatch(result.stdout + result.stderr, /private-hand|hidden-marker/);
  return JSON.parse(result.stdout);
}

test("developer trial verifies timeout moves, bots, and all terminal views without saving a match", async t => {
  const { dir, file } = await fixture(t, source.replace("init(seats) {", `
    initialEvents(state) {
      state.position = 0;
      return [{ type: "deal", visibility: { seats: [1] }, data: { key: "hidden-marker" } }];
    },
    init(seats) {`).replace("pilot: seats[0], position: 0", "pilot: seats[0], position: 9"));
  const report = await cli([file, id, "--seed", "42", "--seats", "2"]);
  assert.equal(report.ok, true);
  assert.equal(report.seed, 42);
  assert.match(report.rules_id, /^star_race@1\.0\.0:[0-9a-f]{64}$/);
  assert.deepEqual(report.trials.map(t => [t.mode, t.actions, t.timeouts, t.views]), [
    ["defaults", 11, 11, 3], ["bots", 5, 0, 3],
  ]);
  assert.deepEqual((await readdir(dir)).sort(), ["catalog.json", "game.mjs"]);
});

test("a package without bots needs only a default-move trial, with errors limited to host labels", async t => {
  const code = source.slice(0, source.indexOf("  createBot(")) + "};";
  const { file } = await fixture(t, code.replace('timeoutAction: () => ({ type: "drift" })',
    'timeoutAction() { throw new Error("private-hand"); }'));
  const report = await cli([file, id], 1);
  assert.equal(report.ok, false);
  assert.equal(report.trials.length, 1);
  assert.equal(report.trials[0].mode, "defaults");
  assert.equal(report.trials[0].issue, "timeoutAction");
});

test("replay checks visibility even when the resulting scores agree", async t => {
  const code = "let validated = false;\n" + source
    .replace("validate(state, seat, action) {", "validate(state, seat, action) { validated = true;")
    .replace('type: "ship_moved", data:', 'type: "ship_moved", visibility: validated ? "all" : { seats: [seat] }, data:');
  const { file } = await fixture(t, code);
  const [entry] = await loadCatalog(file);
  const result = await runTrial(entry.game, { mode: "defaults", seats: 2, seed: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.stage, "replay");
  assert.equal(result.issue, "event_mismatch");
});

test("invalid arguments or a missing package do not start a trial", async () => {
  const example = fileURLToPath(new URL("../../examples/planet.json", import.meta.url));
  assert.equal((await cli([example, id, "--seed", "-1"], 2)).ok, false);
  assert.equal((await cli([example, id, "--seats", "3"], 2)).issue, "invalid_seats");
  assert.equal((await cli([example, "othello"], 1)).issue, "installed_game_required");
});

test("bot failures after accepting a move cannot produce a passing report", async t => {
  const code = source.replace('submit({ type: pulse ? "pulse" : "drift" });',
    'submit({ type: pulse ? "pulse" : "drift" }); throw Error("private-hand");');
  const { file } = await fixture(t, code);
  const [entry] = await loadCatalog(file);
  const result = await runTrial(entry.game, { mode: "bots", seats: 2, seed: 8 });
  assert.deepEqual(result, { ok: false, mode: "bots", stage: "match", issue: "bot_act_failed", turn: 1 });
});

test("verify runs only the selected package and warns about spectator-private output without printing it", async t => {
  const { file } = await fixture(t, source.replace('private: {}', 'private: { hand: "private-hand" }'));
  const manifest = JSON.parse(await readFile(file, "utf8"));
  manifest.games.unshift({ id: "other", module: "./unrelated.mjs", version: "1.0.0" });
  await writeFile(file, JSON.stringify(manifest));
  const report = await cli([file, id]);
  assert.equal(report.ok, true);
  assert.deepEqual(report.trials[0].warnings, ["spectator_private_visible"]);
});
