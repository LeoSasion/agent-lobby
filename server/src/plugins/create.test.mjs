import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadCatalog } from "./catalog.ts";
import { createProject } from "./create.mjs";
import { createIsolatedMatch } from "./isolated.ts";

const cli = fileURLToPath(new URL("./create.mjs", import.meta.url));
const run = promisify(execFile);

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), "arena-create-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const create = (...args) => run(process.execPath, [cli, ...args], {
    cwd: dir,
    env: { ...process.env, ARENA_GAME_CATALOG: join(dir, "planet.json") },
  });
  return { dir, create };
}

test("a fresh project is editable, isolated from the station and playable with the installed-game runner", async t => {
  const { dir, create } = await workspace(t);
  const id = "demo-game_2";
  const target = "开发 示例";
  const project = join(dir, target);
  const station = join(dir, "planet.json");
  await writeFile(station, '{"games":[]}');
  const { stdout } = await create(id, target);
  assert.ok(stdout.includes(`npm run verify:game -- '${join(project, "games.json")}' ${id}`));
  assert.equal(await readFile(station, "utf8"), '{"games":[]}');
  assert.deepEqual((await readdir(project)).sort(), [id + ".mjs", "games.json"]);
  const manifest = join(project, "games.json");
  const source = join(project, id + ".mjs");
  const initial = await readFile(source, "utf8");
  assert.doesNotMatch(initial, /star_race|星港接力|灯塔星|晚灯/);
  const config = JSON.parse(await readFile(manifest, "utf8"));
  assert.deepEqual(config.games, [{ id, module: `./${id}.mjs`, version: "1.0.0", records: "session" }]);

  // A developer can edit the source without having to update a digest.
  await writeFile(source, initial.replace("待填写", "测试作者"));
  const [plugin] = await loadCatalog(manifest);
  assert.equal(plugin.game.meta.name, id);
  assert.equal(plugin.author, "测试作者");
  assert.equal(plugin.source, "installed");
  assert.equal(plugin.records, "session");
  const drivers = new Map([[1, plugin.createBot(0)], [2, plugin.createBot(1)]]);
  const match = createIsolatedMatch({ game: plugin.game, drivers, botSeats: [1, 2], seed: 1 });
  const result = await match.run();
  assert.equal(result.events.at(-1).type, "match_ended");
  assert.deepEqual(Object.values(result.scores).sort(), [0, 1]);
});

test("usage errors, invalid IDs and reserved IDs create nothing", async t => {
  const { dir, create } = await workspace(t);
  await assert.rejects(create("demo", "out", "extra"), { code: 2, stderr: /用法/ });
  for (const id of ["../outside", "BadID", "constructor", "a".repeat(65), "othello"]) {
    assert.throws(() => createProject(id, join(dir, "out")), /invalid game id|保留 ID/);
  }
  assert.deepEqual(await readdir(dir), []);
});

test("existing files, empty directories, existing projects and final symlinks are never reused", async t => {
  const { dir } = await workspace(t);
  const empty = join(dir, "empty");
  const occupied = join(dir, "occupied");
  await mkdir(empty);
  await mkdir(occupied);
  await writeFile(join(occupied, "games.json"), "keep");
  await symlink(empty, join(dir, "link"), "dir");
  await symlink(join(dir, "missing"), join(dir, "dangling"), "dir");
  for (const name of ["empty", "occupied", "occupied/games.json", "link", "dangling"]) {
    assert.throws(() => createProject("demo", join(dir, name)), { code: "EEXIST" });
  }
  assert.deepEqual(await readdir(empty), []);
  assert.deepEqual(await readdir(occupied), ["games.json"]);
  assert.equal(await readFile(join(occupied, "games.json"), "utf8"), "keep");
  assert.ok((await lstat(join(dir, "link"))).isSymbolicLink());
  assert.ok((await lstat(join(dir, "dangling"))).isSymbolicLink());
  await assert.rejects(lstat(join(dir, "missing")), { code: "ENOENT" });
});

test("two creators racing for one directory cannot mix packages or overwrite the winner", async t => {
  const { dir, create } = await workspace(t);
  const ids = ["alpha", "beta"];
  const attempts = await Promise.allSettled(ids.map(id => create(id, "output")));
  assert.equal(attempts.filter(r => r.status === "fulfilled").length, 1);
  const winner = ids[attempts.findIndex(r => r.status === "fulfilled")];
  const project = join(dir, "output");
  assert.deepEqual((await readdir(project)).sort(), [winner + ".mjs", "games.json"]);
  const { games } = JSON.parse(await readFile(join(project, "games.json"), "utf8"));
  assert.equal(games[0].id, winner);
  assert.equal(games[0].module, `./${winner}.mjs`);
});
