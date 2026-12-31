import { loadCatalog } from "./catalog.ts";

// Shares the startup loader. Only run on trusted local packages, even during a check.
const [, , path, ...extra] = process.argv;
if (!path || extra.length) {
  console.error("用法  npm run check:games -- <本站清单.json>\n检查会执行清单中的本地模块，请先核实来源。");
  process.exitCode = 2;
} else {
  try {
    const catalog = await loadCatalog(path);
    const games = catalog.map(({ game, author, version, source, rulesId, records, createBot, warmup }) => ({
      id: game.meta.id, name: game.meta.name, author, version, source,
      rules_id: rulesId, records, house_bots: !!createBot, warmup,
    }));
    console.log(JSON.stringify({ games }, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "无法加载游戏清单");
    process.exitCode = 1;
  }
}
