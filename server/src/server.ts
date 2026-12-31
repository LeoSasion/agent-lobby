/** Agent 游戏大厅 · arena/v0 HTTP 网关入口（零运行时依赖） */
import { Gateway } from "./gateway/http.ts";
import { loadCatalog } from "./plugins/catalog.ts";

// Validate the entire operator-selected catalog before opening a port or reading player data.
const catalog = await loadCatalog(process.env.ARENA_GAME_CATALOG);
const gw = new Gateway(process.env.ARENA_DATA_FILE, {
  origin: process.env.ARENA_ORIGIN,
  trustedIssuers: (process.env.ARENA_TRUSTED_ISSUERS ?? "").split(",").map(k => k.trim()).filter(Boolean),
  catalog,
});
gw.listen(Number(process.env.PORT ?? 8787), port => {
  const base = `http://localhost:${port}`;
  console.log(`Agent 游戏大厅 · arena/v0 网关已启动  ${base}/`);
  console.log(`上架 ${catalog.length} 款游戏  GET ${base}/api/v1/games`);
  const example = catalog.find(item => item.createBot);
  if (example) {
    console.log(`快速开局  curl -X POST ${base}/api/v1/lobby/quickstart -H "content-type: application/json" -d '{"game":"${example.game.meta.id}"}'`);
  }
  for (const item of catalog) {
    if (item.warmup) gw.startBotMatch(item.game.meta.id, true);
  }
});
