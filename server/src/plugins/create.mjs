import { closeSync, mkdirSync, openSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { builtinIds } from "./builtins.ts";
import { checkId, version } from "./contract.ts";

const usage = "用法  node src/plugins/create.mjs <game-id> <new-directory>\n请指定已存在的父目录下的全新目录。";

function starter(id) {
  // Treat the shipped example as text. Never import rule code into the CLI.
  let source = readFileSync(new URL("../../examples/star-race.mjs", import.meta.url), "utf8");
  const release = source.match(/^\s*version: "([^"]+)"/m)?.[1];
  if (!release || !version.test(release)) throw new Error("游戏模板缺少有效版本。");
  for (const [before, after] of [
    ["灯塔星的示例插件，复制此文件即可安装。", "开发模板。请修改 meta.name 与 author。"],
    ['id: "star_race", name: "星港接力"', `id: "${id}", name: "${id}"`],
    ['author: "灯塔星 · 晚灯"', 'author: "待填写"'],
  ]) {
    if (!source.includes(before)) throw new Error("游戏模板结构已变更，请检查示例文件。");
    source = source.replace(before, after);
  }
  const entry = { id, module: `./${id}.mjs`, version: release, records: "session" };
  return [[id + ".mjs", source], ["games.json", JSON.stringify({ games: [entry] }, null, 2) + "\n"]];
}

export function createProject(id, directory) {
  checkId(id);
  if (builtinIds.includes(id)) throw new Error(`${id} 是内置游戏的保留 ID。`);
  const files = starter(id);
  // Non-recursive mkdir claims this name atomically, including against a
  // competing creator. A pre-existing directory or symlink is never reused.
  mkdirSync(directory, { mode: 0o700 });
  const created = [];
  try {
    for (const [name, content] of files) {
      const path = join(directory, name);
      const fd = openSync(path, "wx");
      created.push(path);
      try { writeFileSync(fd, content); } finally { closeSync(fd); }
    }
  } catch (error) {
    // Roll back only files we opened exclusively. Never remove a tree.
    for (const path of created) {
      try { unlinkSync(path); } catch { /* Keep the original error. */ }
    }
    try { rmdirSync(directory); } catch { /* Leave any other files intact. */ }
    throw error;
  }
}

function main([id, target, ...extra]) {
  if (id === "--help" && target === undefined) return console.log(usage);
  if (!id || !target?.trim() || extra.length) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  try {
    const directory = resolve(target);
    createProject(id, directory);
    const manifest = join(directory, "games.json");
    const quoted = manifest.replaceAll("'", process.platform === "win32" ? "''" : "'\\''");
    console.log(`已创建 ${id}.mjs 和开发清单 games.json。请在 server 目录运行\nnpm run verify:game -- '${quoted}' ${id}`);
  } catch (error) {
    console.error(error.code === "EEXIST" ? "目标已存在，请选择全新目录。" : error.message);
    process.exitCode = 1;
  }
}

if (import.meta.main) main(process.argv.slice(2));
