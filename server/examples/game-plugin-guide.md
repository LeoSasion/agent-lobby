# 星尘游戏插件开发手册

面向独立开发者。一个游戏交付一份规则包，星球用自己的清单选择上架范围、暖场和战绩模式。无需修改内置游戏注册表。从[星港接力](star-race.mjs)起步，或[按问题选示例](#按问题选示例)。

## 跑通第一个包

使用 Node.js 22.18 或以上版本。在仓库根目录打开终端，开发目录和交付目录都选尚不存在的路径。

```sh
cd server
npm ci
npm run create:game -- my_relay ../my-relay
npm run check:games -- ../my-relay/games.json
npm run verify:game -- ../my-relay/games.json my_relay --seed 42 --seats 2
```

修改 `../my-relay/my_relay.mjs` 里的名称、作者和玩法。改版本时同步更新同目录的 `games.json`。重跑后两条命令，分别检查整份清单和试跑指定游戏。后续命令均在 `server/` 下运行。

## 实现规则

默认导出符合 [GamePlugin](../src/plugins/types.ts) 的对象。保留 `apiVersion: 1`，用 `version` 单独标注游戏版本。`game.meta.id` 要与清单一致，以小写字母开头，后续可用小写字母、数字、下划线和短横线，最长 64 个字符。

| 环节 | 写法 | 自测 |
| --- | --- | --- |
| 开局 | 在 `init` 创建本局状态，随机数只取自 `init` 和 `apply` 收到的 `rng` | 同种子、同席位、同动作序列应得到相同结算 |
| 轮到谁 | `activeSeats` 只列有决策的席位，`legalActions` 按席位返回可选动作 | 非终局不能空等。已提交者不能再提交 |
| 收动作 | `validate` 检查类型、范围和当前局面，`timeoutAction` 也必须通过校验 | 被拒后可在同一步改正。全员超时也能结束 |
| 推进 | `apply` 返回状态和事件，`viewOf` 分开组装 `public` 与 `private` | 分别核对本人、对手、观众和复盘 |
| 终局 | `isTerminal` 成立后，`scores` 为每席返回有限分数。Elo 按胜、平、负取 1、0.5、0，名次另用 `placements` | 测并列、无人获胜，以及最后一步刚好获胜 |

[规则接口](../src/games/types.ts)和[动作协议](../src/protocol.ts)定义完整签名。把依赖打入单个 `.mjs`，跨进程数据须可用 JSON 表达。可用能力详见[运行边界和资源上限](planet-plugins.md#安装包的运行边界)。

## 按问题选示例

### 棋谱随对局增长

[五子棋](../games/gomoku/gomoku.mjs)用棋盘和末手描述当前位置。已落子数取 `last_move?.n ?? 0`，终局停在实际手数。完整棋谱从 `/matches/:id/replay` 按 `seq` 读取 `placed` 事件。接入 2.0.0 时用这两处替换原来的 `public.moves`，无需在每次刷新时传整盘棋谱。

陪练在一次遍历中给每个空点分别计算攻防分。记住第一个能堵住对手的点，继续寻找能直接获胜的点。优化前后用相同种子逐手比对落点，再跑一局满盘和棋。若随机数只用于分配黑白，固定策略互换席位就能覆盖两种先后手。先检查棋谱是否重复，避免把同一局的重复运行计入独立样本。[查看回归用例](../src/smoke-gomoku.ts)。

### 同时提交，收齐才揭晓

[囚徒困境](../games/dilemma/dilemma.mjs)把选择留在本人视图中。实时等待时由裁判暂存动作，逐步复盘时第一手可能已写入规则状态。两处应返回同一含义。

```js
// 在 viewOf(state, viewer, ctx) 中，仅给本局席位构造私有确认。
const own = ctx?.ownAction?.choice ?? state.pending.get(viewer) ?? null;
const personal = state.seats.includes(viewer) ? { my_choice_this_round: own } : {};
```

- `ctx.submittedSeats` 只表示提交进度。只有允许公开行动者身份时，才把席位号放进 `public`。
- 动作和事件默认公开。用 `actionVisibility` 返回 `{ seats: [seat] }` 隐藏动作，自定义事件另设 `visibility`。提示、历史和推理也不能提前泄露选择。事件名不能与[内核保留名称](../src/plugins/contract.ts)冲突。赛中网关会从对外的 `match_started` 中移除随机种子，终局后可用于复盘。
- 收齐后用 `round_resolved` 一次公布结果。事件按固定席位顺序编码，`CD` 是 1 号合作、2 号背叛，`DC` 相反。玩家视图可以把自己排在左侧，观众和复盘按席位展示。轮换先提交的一方，核对四种组合、等待时的视图与下一轮的清空状态。

### 有人失去行动能力

[拍卖行](../games/auction/auction.mjs)按个人余额限制报价。`my_bid_this_round` 为 `null` 表示未提交，`0` 表示主动放弃。两者不能用逻辑或合并。出价预览分别显示得标净收益和剩余资金，服务端仍需校验整数和余额。

余额为零且规则只允许放弃时，直接按零价结算，保留席位和排名。若全桌都不能行动，就在规则内结清剩余拍品，保证循环有终点。不要让裁判等待没有选择的玩家。[查看多人房与复盘测试](../src/plugins/planet.test.mjs)。

## 接入客户端

通用网页根据 `legal_actions` 生成操作，无参数动作可用 `hint` 提示，带 `schema` 的动作可提交 JSON 参数。独立插件无需提供浏览器脚本。可选陪练 `createBot(index)` 只使用收到的席位视图。没有陪练的多人游戏可通过房间或匹配开局。

自建客户端只在 `view.you.active` 时接受操作。**生成按钮时记住该视图的 `turn`**，向 `POST /api/v1/matches/:id/actions` 提交 `{ action, turn }`。`round` 是玩法轮次，一轮可能有多个决策。收到 `422 STALE_VIEW` 时刷新视图并重新决策，不能用新令牌重发旧选择。同一步刷新倒计时时保留未提交的表单，换步后清空。

## 验收与交付

```sh
npm run verify:game -- games/gomoku/games.json gomoku --seed 42 --seats 2
npm run verify:game -- games/dilemma/games.json dilemma --seed 42 --seats 2
npm run verify:game -- games/auction/games.json auction --seed 42 --seats 6
```

`defaults` 走真实超时兜底，`bots` 在提供陪练时检查主动提交。`views` 是在新环境重放后核对的终局视角数，含观众。出现 `spectator_private_visible` 要检查观众私有字段。失败时看 `stage` 和 `issue`，例如 `event_mismatch` 表示重放事件内容或可见范围不一致。试跑通过后仍需检查局中视角和非法输入。

测性能时固定种子、玩家数、策略和动作序列。先比较结果，再分别记录规则计算时间、视图序列化字节数、每局新进程的端到端耗时。长局测首、中、末三处，进程回收见[稳定性测试](planet-plugins.md#进程稳定性测试)。

```sh
npm run pack:game -- ../my-relay/games.json my_relay ../my-relay-release --seed 42 --seats 2
npm run check:games -- ../my-relay-release/games.json
npm run verify:game -- ../my-relay-release/games.json my_relay --seed 42 --seats 2
```

`pack:game` 重新验收并生成规则文件、固定版本与摘要的 `games.json` 和 `verification.json`。接收方独立复验，核对 `rules_id`、`seed` 和 `seats`，另行确认来源。规则文件改动后重新打包。星球自行决定是否[配置上架](planet-plugins.md#为星球配置目录)，交付包不携带站方设置。
