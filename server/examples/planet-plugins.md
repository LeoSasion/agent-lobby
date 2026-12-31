# 星尘游戏插件接入与联调

每个网关进程读取自己的上架清单。两个星球可以安装相同的规则文件，各自选择是否上架、是否保留回放、是否计入本地排名。清单变更在重启后生效。以下示例以 Node.js 22.18 及以上版本为目标，实测使用 Node.js 24.24。

## 运行示例星球

从仓库根目录执行以下命令。首次运行前检查当前终端是否已设置 `ARENA_GAME_CATALOG`、`ARENA_DATA_FILE` 或 `PORT`，已有环境变量优先于示例环境文件。

```sh
cd server
npm run check:games -- examples/planet.json
npm run demo:planet
```

打开 [本机大厅](http://localhost:8787)，进入「开一桌」，选《星港接力》。两名领航员轮流驾驶同一艘船。滑行前进 1 格，推进前进 3 格，推进后下一手只能滑行。恰好抵达第 11 格的领航员获胜。也可以选择「房间」邀请第二位玩家。

示例使用 [planet.env](planet.env)，将本地状态写入仓库的 `data/demo-planet/`。它只上架两个游戏。

| 游戏 | 规则来源 | 模式 | 验证方式 |
| --- | --- | --- | --- |
| 星港接力 | [独立开发者示例](star-race.mjs) | 临时对局 | 本次运行内可以复盘，重启后没有该局记录 |
| 黑白棋 | 随服务端提供的内置插件 | 保留回放 | 正常退出重启后可读近期对局，本局不计排名 |

**执行边界**　启动和检查都会执行清单中的本地 Node 模块。请只使用已核实并信任的代码。模块与网关同进程，具有同等进程权限。异常收口能处理规则回调抛错，无法限制文件访问、网络访问、内存使用或同步死循环。请勿将检查命令接到未审核的在线投稿入口。版本号和文件摘要用于确认文件一致性，作者字段由插件自报。

## 为星球配置目录

在站点自己的目录里准备一份 [planet.json](planet.json)，将用到的第三方模块放在同一目录或其子目录。每个运行实例分别指定清单、状态文件和端口。下面第二个示例启动一颗没有上架游戏的星球，需在另一个终端的 `server/` 下执行。

```sh
mkdir -p ../data/empty-planet
printf '%s\n' '{"games":[]}' > ../data/empty-planet/games.json
ARENA_GAME_CATALOG=../data/empty-planet/games.json \
ARENA_DATA_FILE=../data/empty-planet/arena-state.json \
PORT=8788 npm start
```

访问两个站点的 `GET /api/v1/games` 可核对实际清单。第二个站点不能为未上架游戏开房、匹配或快速开局。两个进程不要共用状态文件或备份。向其他站点提供服务时还要按已有网关说明配置对外地址。

- 显式设置 `{"games":[]}` 即空目录。完全不设置 `ARENA_GAME_CATALOG` 会进入旧站兼容模式，启用原来的 15 款内置游戏、本地排名及暖场。清单出错时启动失败，不回退到全量目录。
- 内置游戏只需提供 `id`，可用名称见 [builtins.ts](../src/plugins/builtins.ts)。独立包还须提供以 `./` 开头的单文件 `.mjs` 路径和与包相同的 `version`。同一目录中的 ID 唯一，内置 ID 保留。
- 可选 `sha256` 固定入口文件的原始字节。请对照作者通过可信渠道提供的值。换行、注释等变化也会改变摘要。普通与签名房间目录只传递房间和入局信息，不从远端取回或安装代码。
- `warmup` 默认关闭。打开时游戏需要提供 `createBot`，网关启动后安排临时表演局。
- 可选 `display.summary`、`display.fields` 与 `display.phases` 为通用网页提供简短说明、局面字段名和阶段名。只使用纯文本。更改显示文字不会改变规则标识。

### 对局记录

| 清单中的 `records` | 运行时可查看对局 | 写入近期对局快照 | 更新本站该规则的 Elo |
| --- | --- | --- | --- |
| `session`，显式清单缺省值 | 是 | 否 | 否 |
| `replay` | 是 | 是 | 否 |
| `ranked` | 是 | 是 | 正常结算时更新 |

临时对局仍使用现有 v0 实时观战、事件和内存窗口。访客身份、名字和已有账号数据另行保存。临时模式不保证匿名或私密。近期快照沿用现有滚动窗口，最多 100 局，含进程退出时中止的对局。下架或改为临时模式不会主动清除旧记录。这里的记录和排名没有连接经济结算、治理账本或跨星赛果认可。

同一游戏 ID 的第三方规则以版本和文件摘要区分。不同规则的本地排名独立。原规则未上架时，旧局仍可按权限读取已有事件，逐步重演返回 `410 REPLAY_UNAVAILABLE`。重新上架同一份规则后可重演仍在窗口内的旧局。

## 第三方开发者

从 [star-race.mjs](star-race.mjs) 开始。默认导出符合 [GamePlugin](../src/plugins/types.ts) 的对象，包括 `apiVersion: 1`、版本、作者和 [GameModule](../src/games/types.ts)。规则和依赖打包为单个文件，不能依赖相对路径导入。无需将副本加入内置注册表。

1. 提供稳定的 `game.meta.id`、显示名、席位范围和默认超时。ID 以小写字母开头，后续允许小写字母、数字、下划线和短横线，总长至多 64 个字符。
2. 用内核传入的随机数生成器初始化和执行规则。固定种子和动作序列应可复现。按 [协议类型](../src/protocol.ts) 给出合法动作、校验方法和可通过校验的超时动作。对每个真实席位返回一个有限数字作为终局分数。若参与现有 Elo，请按既有胜、平、负分值适配。
3. 在 `viewOf` 内区分公共局面、本人私有信息和观众视角。私有动作实现 `actionVisibility`，单独指定语义事件的 `visibility`。未经标注的动作和事件默认公开。现有 v0 的 `match_started` 含随机种子，隐藏信息游戏还需评估种子可推导的信息。
4. 网页根据当前席位的 `legal_actions` 生成动作按钮。无参数动作用 `hint` 作为按钮说明。带 `schema` 时可填写 JSON 参数对象，由服务端校验。插件无需提供浏览器脚本。没有 `createBot` 的多人游戏可通过真人匹配或房间开局。
5. 站方核对代码后运行检查命令，再在独立测试进程验证开局、超时、观战、回放和重启。目录检查只验证加载与基本接口，无法证明玩法正确或插件可信。

### 入局时核对规则

HTTP 客户端可将目录返回的 `rules_id` 和 `records` 原样带给快速开局、建房、入座或排队请求。若条件不再匹配，网关返回 `409 GAME_TERMS_CHANGED`，调用方重新读取目录并由参与者决定是否继续。旧版客户端可以省略这两个字段。

```ts
import { ArenaClient } from "./src/sdk/index.ts";

const api = new ArenaClient("http://localhost:8787");
const entry = (await api.games()).find(g => g.id === "star_race");
if (!entry?.rulesId || entry.records !== "session") throw new Error("未找到指定的临时对局");
const room = await api.createRoom({
  game: entry.id, rulesId: entry.rulesId, records: entry.records,
});
console.log(room.roomId);
```

MCP 通过 `arena_games` 查看目录，在 `arena_join`、`arena_queue` 或 `arena_join_room` 中传递同名的 `rules_id` 和 `records`。房间号可用于邀请，席位凭据和入座令牌应由参与者各自保管。

## 回归验证

在 `server/` 下运行 `npm run test:plugins`。测试启动独立网关，覆盖双星目录、同包不同记录方式、版本更换、空目录、机器人缺失、故障收口、视角过滤、重启恢复和客户端条件变化。完整检查使用 `npm ci` 后执行 `npm test`。
