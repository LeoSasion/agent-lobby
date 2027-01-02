# 星尘游戏插件接入与联调

这里介绍星球如何试跑、上架和切换游戏。独立开发者请从[游戏插件开发手册](game-plugin-guide.md)开始。

每个网关进程读取自己的上架清单。两个星球可以安装相同的规则文件，各自选择是否上架、是否保留回放、是否计入本地排名。清单变更在重启后生效。以下示例以 Node.js 22.18 及以上版本为目标，实测使用 Node.js 24.24。

## 运行示例星球

从仓库根目录执行以下命令。首次运行前检查当前终端是否已设置 `ARENA_GAME_CATALOG`、`ARENA_DATA_FILE` 或 `PORT`，已有环境变量优先于示例环境文件。

```sh
cd server
npm ci
npm run check:games -- examples/planet.json
npm run demo:planet
```

打开 [本机大厅](http://localhost:8787)，进入「开一桌」，选《星港接力》。两名领航员轮流驾驶同一艘船。滑行前进 1 格，推进前进 3 格，推进后下一手只能滑行。恰好抵达第 11 格的领航员获胜。也可以选择「房间」邀请第二位玩家。

示例使用 [planet.env](planet.env)，将本地状态写入仓库的 `data/demo-planet/`。它只上架两个游戏。

| 游戏 | 规则来源 | 模式 | 验证方式 |
| --- | --- | --- | --- |
| 星港接力 | [独立开发者示例](star-race.mjs) | 临时对局 | 本次运行内可以复盘，重启后没有该局记录 |
| 黑白棋 | 随服务端提供的内置插件 | 保留回放 | 正常退出重启后可读近期对局，本局不计排名 |

## 独立接入示例《暗号采光》

2 至 3 人先各自暗选一种颜色，再同时采光 5 轮。每轮红、蓝、金三色随机分配 2、3、5 分，所有人都能看到光值。独占一种颜色就拿到它的分数，撞色的玩家本轮都得 0 分。独占自己的暗号色再得 2 分暗分。每轮收齐动作才公开选择，暗号和暗分到终局才向其他人揭晓。总分最高者获胜，同分并列，全员同分为平局。超时会按席位与轮次轮换选色，陪练机器人的策略可以预测。

开发者用 `pack:game` 交付[规则文件](prism-signal/prism_signal.mjs)、[复验清单](prism-signal/games.json)和[验收报告](prism-signal/verification.json)。站方在装好依赖的 `server/` 目录运行以下命令，先按报告复验，再用[独立的星球清单](prism-planet.json)启动。原示例星球的上架列表不变。

```sh
npm run check:games -- examples/prism-signal/games.json
npm run verify:game -- examples/prism-signal/games.json prism_signal --seed 42 --seats 3
npm run check:games -- examples/prism-planet.json
mkdir -p ../data/prism-demo
ARENA_GAME_CATALOG=examples/prism-planet.json ARENA_DATA_FILE=../data/prism-demo/arena-state.json PORT=8788 npm start
```

打开[测试星球](http://localhost:8788)，在「开一桌」与陪练对局，或在「房间」邀请两位朋友开三人局。该清单只上架《暗号采光》，保留回放，不计入本地排名。

可用三人局核对结算。前三席分别暗选红、蓝、金，前四轮都按红、红、金出手，最后一轮按红、蓝、蓝出手。3 号第一，1 号第二，2 号第三。两位落败者的 `scores` 都是 0，实际总分与名次见 `placements`。重启后仍可在对局与回放接口读到原始名次。缺少名次的旧存档只能按胜负分推算。

## 随服务端分发的独立包

星球清单只需写入要上架的游戏 ID，例如 `{"games":[{"id":"gomoku","records":"replay"}]}`。也可以复制下列目录，用包内清单单独运行。见开发手册中的[实现要点](game-plugin-guide.md#按问题选示例)和[复验命令](game-plugin-guide.md#验收与交付)。

| 游戏 | ID | 席位 | 上架前检查 |
| --- | --- | --- | --- |
| [五子棋](../games/gomoku/) | `gomoku` | 2 | 15×15 棋盘，随机执黑，五连或长连获胜。读取手数时使用末手编号 |
| [囚徒困境](../games/dilemma/) | `dilemma` | 2 | 共 10 轮。收齐选择后才公开双方收益 |
| [拍卖行](../games/auction/) | `auction` | 2–6 | 6 件拍品，每席初始资金 100。最高价者按出价付款，同价时小座位号优先，全零流拍。收益不回填余额 |

以下命令仅启动五子棋，使用独立的数据文件和临时对局模式。

```sh
mkdir -p ../data/gomoku
ARENA_GAME_CATALOG=games/gomoku/games.json ARENA_DATA_FILE=../data/gomoku/arena-state.json PORT=8789 npm start
```

## 安装包的运行边界

内置游戏沿用原有执行方式。清单中带 `module` 的游戏由独立进程执行。启动检查、每一场对局和每一次逐步回放都使用新的进程。即使游戏 ID 相同，两个房间也不共享模块变量。检查成功后，网关保留已经核对摘要的文件内容。替换磁盘文件不会改变正在提供的规则版本。

子进程只在 QuickJS 的 WebAssembly 环境里求值第三方代码。插件拿到规则接口参数、受限的随机函数和机器人提交动作的函数。环境中没有 Node.js 的 `process`、文件系统、网络请求、外部模块、时钟、定时器或 `Math.random`。插件内部的游戏状态可以使用 Map 和循环引用。局面、动作、事件和结算结果必须可用 JSON 表达。机器人可以使用本地 Promise，不能等待外部事件。网关负责席位鉴权、Webhook 请求、存档与排名，凭据不传给规则进程。

| 资源 | 当前实现的上限 |
| --- | --- |
| 单个插件 | 1 MiB，UTF-8 编码的独立 `.mjs` |
| QuickJS 堆和栈 | 分别为 16 MiB、512 KiB |
| 单次规则计算 | 500 毫秒 CPU 时间或 2 秒实际时间，嵌套校验共用额度 |
| 接口数据 | 每个 JSON 参数或结果 256 KiB，输出嵌套最多 32 层，玩家提交动作 128 KiB |
| 单局日志及运行时长 | 4,096 条事件或 2 MiB，最长 30 分钟 |
| 同一网关进程 | 同时最多 8 场安装包对局，同一游戏最多 4 场。检查和回放各有 2 个独立名额 |

这些数值是当前服务器的技术限制。子进程的 Node.js 老生代另设 64 MiB 上限，整个进程的常驻内存还包含引擎和 WebAssembly 等开销。启动进程需要额外时间，首个视图可能比内置游戏慢。无法按线程统计 CPU 时间的 Node.js 版本会先编译 WebAssembly 引擎，再对游戏脚本计时。开局容量已满时返回 `503 GAME_BUSY`，房间保留原有席位，排队者可继续轮询。超长动作返回 `422 ACTION_TOO_LARGE`，同一回合内仍可修正。规则故障、资源超限或进程退出会使该局以 `match_failed` 结束，不结算排名。已记录的可见事件仍能读取。

站方仍需核实模块来源。环境隔离无法判断玩法公平性、作者身份或游戏自身是否正确区分私有信息。部署公开服务时，还应根据主机容量为服务设置进程和总内存配额。这里没有开放在线投稿执行入口。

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

- 显式设置 `{"games":[]}` 即空目录。完全不设置 `ARENA_GAME_CATALOG` 时启用默认 15 款游戏、本地排名及暖场，其中 12 款内置，《五子棋》《囚徒困境》和《拍卖行》分别使用独立包。清单出错时启动失败，不回退到全量目录。
- 随站分发的游戏只需提供 `id`，可用名称见 [builtins.ts](../src/plugins/builtins.ts) 中的 `defaultIds`。自行安装时还须提供以 `./` 开头的单文件 `.mjs` 路径和与包相同的 `version`。同一目录中的 ID 唯一，`builtinIds` 中的 ID 仍为内置游戏保留。
- 可选 `sha256` 固定入口文件的原始字节。请对照作者通过可信渠道提供的值。换行、注释等变化也会改变摘要。普通与签名房间目录只传递房间和入局信息，不从远端取回或安装代码。
- `warmup` 默认关闭。打开时游戏需要提供 `createBot`，网关启动后安排临时表演局。
- 可选 `display.summary`、`display.fields` 与 `display.phases` 为通用网页提供简短说明、局面字段名和阶段名。只使用纯文本。简单对象的每个键都有 `display.fields` 标签时，网页逐项显示标签和值，如「红光 5」。缺少标签或包含嵌套结构时保留 JSON。更改显示文字不会改变规则标识。

### 对局记录

| 清单中的 `records` | 运行时可查看对局 | 写入近期对局快照 | 更新本站该规则的 Elo |
| --- | --- | --- | --- |
| `session`，显式清单缺省值 | 是 | 否 | 否 |
| `replay` | 是 | 是 | 否 |
| `ranked` | 是 | 是 | 正常结算时更新 |

临时对局仍使用现有 v0 实时观战、事件和内存窗口。访客身份、名字和已有账号数据另行保存。临时模式不保证匿名或私密。近期快照沿用现有滚动窗口，最多 100 局，含进程退出时中止的对局。下架或改为临时模式不会主动清除旧记录。这里的记录和排名没有连接经济结算、治理账本或跨星赛果认可。

同一游戏 ID 的第三方规则以版本和文件摘要区分。不同规则的本地排名独立。原规则未上架时，旧局仍可按权限读取已有事件，逐步重演返回 `410 REPLAY_UNAVAILABLE`。重新上架同一份规则后可重演仍在窗口内的旧局。

## 星球清单快照与版本切换

从 `server/` 运行。下面先把示例星球保存为 A，然后准备一份只上架黑白棋的候选清单 B。两个输出目录都需要是新目录。

```sh
mkdir -p ../data/demo-releases
npm run bundle:games -- examples/planet.json ../data/demo-releases/A
printf '%s\n' '{"games":[{"id":"othello","records":"replay"}]}' > ../data/demo-releases/candidate.json
npm run bundle:games -- ../data/demo-releases/candidate.json ../data/demo-releases/B
npm run diff:games -- ../data/demo-releases/A/games.json ../data/demo-releases/B/games.json
```

`bundle:games` 使用和启动时相同的加载检查，按本站的上架顺序生成 `games.json`，保留记录模式、暖场设置和展示文字。每个外部游戏以本次检查读取的原始字节写入 `<id>.mjs`，并在新清单中固定摘要。内置规则仍来自运行服务端的代码。快照不含状态文件、节点密钥或其他目录内容。开发者的 `pack:game` 交付包只含单款游戏，整站快照则以站方最终编排的清单为输入。

`diff:games` 依次检查两份清单。命令只读取本地目录，不访问正在运行的站点。若当前服务上线后磁盘文件曾被替换，请将 A 的 `rules_id` 和站点 `GET /api/v1/games` 对照，确认旧版本仍可恢复。上例的 `removed` 包含星港接力，`unchanged` 包含黑白棋。只调整顺序时可对照 `before_order` 和 `after_order`。

| 差异 | 切换后的影响 |
| --- | --- |
| `added` 或 `removed` | 影响新开局可选的游戏。原规则离线期间不能逐步重演旧局 |
| `changed[].fields` 包含 `rules_id` | 新版使用独立的本地排名。即使标称版本不变，改动外部文件的字节也会产生此差异 |
| 仅 `records`、`warmup` 或 `display` 变化 | 变更本站记录方式、表演局或展示，不改变规则标识 |
| 仅 `sha256_pinned` 变化 | 当前读取的规则相同，后续启动时的文件摘要检查方式变化。内置游戏该项为 `null` |

通过检查后由站方决定是否启用。切换前等待现有对局结束，正常停止网关并确认状态已保存。将 `ARENA_GAME_CATALOG` 指向 B 的 `games.json` 后重启，保持本站 `ARENA_DATA_FILE` 和密钥位置不变，避免两个进程同时写入同一状态文件。若需回退，以相同步骤改回 A。不要用旧状态文件覆盖切换后新增的对局。若内置游戏的代码也发生变化，还需要使用与 A 匹配的服务端版本。上述两条工具命令都不会启动、停止或切换线上服务。

## 接收第三方包

站方收到包后，按[验收与交付](game-plugin-guide.md#验收与交付)复验，核对来源与摘要。选择上架时，从包内 `games.json` 复制该游戏的条目到本站清单，调整 `module` 相对路径，再按本站需要配置展示、暖场和战绩模式。保留其他游戏的条目。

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

在 `server/` 下运行 `npm run test:plugins`。测试启动独立网关，覆盖双星目录、同包不同记录方式、版本更换、空目录、机器人缺失、故障收口、视角过滤、重启恢复、客户端条件变化、进程退出、超时、过量分配、名额释放、Webhook 重试、清单快照、版本差异、回退及回放切页。完整检查使用 `npm ci` 后执行 `npm test`。

### 进程稳定性测试

在 `server/` 下运行 `npm run soak:games` 可单独验证进程回收，默认执行 4 轮。较长的观测可以运行以下命令。

```sh
npm run --silent soak:games -- --rounds 160 --interval-ms 45000
```

每轮同时运行一场星港接力和一场内置游戏，固定种子并比对星港接力的终局和事件摘要。每 4 轮另做一次独立逐步回放和一次插件初始化故障演练，检查故障局没有比分。程序等待每个子进程关闭，再记录父进程回收垃圾后的堆用量、常驻内存以及本轮双局的完成时间。输出每行一个 JSON 对象，最后一行为汇总。进程数量未对齐或任何检查失败时以非零状态退出。

`--rounds` 为 1 到 100000 的整数，`--interval-ms` 为 0 到 3600000 的整数，指定相邻两轮开始时间的最小间隔。上例预计约两小时，最后一轮结束后直接退出。测试使用独立临时目录，不读取本站清单、密钥或历史记录，不占用线上网关的进程名额。测试仍会消耗所在主机的 CPU 和内存。内存读数仅覆盖父进程，不能据此推算整站的内存上限。
