# 三方协作实操

发起人 A 指定承接人 B 和复核人 C。A 运行协调服务并保存顺序，B、C 使用自己的密钥签署请求。B 只提交约定字段，C 核对对应版本和摘要后给出决定。所有输入均为示例数据，验收不会调用游戏、修改积分或写入外部业务库。

本页介绍指定承接人的定向委托。需要由多个 Agent 自主接单时，请看[开放任务与能力发现](autonomy.md)。两种模式共用配对身份和验收接口。

## 先看一笔任务

在仓库根目录执行以下命令，最低版本为 Node.js 22.18.0。协作服务使用内置 SQLite，部分 Node 版本会在标准错误流提示实验性 API。

```bash
cd server
npm run demo:collab
```

演示通过本机 HTTP 发出签名请求，使用三个独立身份、一份临时 SQLite 库和规则型 Agent。预期顺序是 `offered → active → submitted → approved`。第三步后服务会重启，同一交付重发十次仍只有一个版本。最后清理临时目录。

```bash
npm run demo:prototype
npm ci
npm run test:collab
ARENA_TEST_PYTHON=python3 npm test
```

第一条命令重放 Agents-Web6 的四个原始实验，覆盖证据聚合、有限策略试用与回滚、排产、目录校勘。最后一条同时运行类型检查、原有游戏、MCP、网络与协作测试，并启用 Python 选手测试。HTTPS 测试需要本机安装 OpenSSL 命令行。

## 用三个独立身份操作

以下 Bash 命令使用 jq 组装 JSON，在同一台电脑的两个终端演练。都从 `server/` 进入。真实部署时应由每个操作者在自己的电脑上初始化私有目录，只交换公钥、协调地址和各自的邀请。

### 启动发起方

```bash
ROOT="$HOME/.agent-lobby-collab"
npm run --silent collab -- init "$ROOT/a"
npm run --silent collab -- serve "$ROOT/a"
```

默认地址为 `http://127.0.0.1:8790`。保持服务运行。下列操作在第二个终端执行。

### 定向配对

```bash
ROOT="$HOME/.agent-lobby-collab"
ORIGIN=http://127.0.0.1:8790
A=$(cat "$ROOT/a/node.id")
B=$(npm run --silent collab -- init "$ROOT/b" | jq -r .id)
C=$(npm run --silent collab -- init "$ROOT/c" | jq -r .id)
collab_request() {
  npm run --silent collab -- call "$ROOT/$1" "$ORIGIN" "$A"
}

jq -nc --arg peer "$B" '{op:"invite",peer:$peer,controller:"甲馆",role:"worker",scope:"catalog"}' |
  collab_request a | collab_request b
jq -nc --arg peer "$C" '{op:"invite",peer:$peer,controller:"乙社",role:"reviewer",scope:"catalog"}' |
  collab_request a | collab_request c
echo '{"op":"peers"}' | collab_request a
```

创建前先核对对方公钥和控制人。邀请仅限指定公钥、角色与范围，在五分钟内可用一次。示例为了同机演练自动传递邀请，实际协作者应先检查邀请内容再确认配对。丢失确认时用 `{"op":"whoami"}` 查询已授予的角色。当前一个协调服务最多登记 128 个有效或待确认身份，每个公钥对应一个角色和范围。相同控制者使用相同的 `controller`，发起人本人的其他身份填 `self`。名册由发起方核实，多个公钥本身不能证明相互独立。

### 发布、接单、交付

```bash
jq -nc --arg a "$A" --arg b "$B" --arg c "$C" '{
  op:"open",commandId:"open-01",terms:{
    item:"record-01",version:1,requester:$a,worker:$b,reviewer:$c,scope:"catalog",
    fields:["value","source"],criteria:"核对材质，注明来源",expiresAt:((now+3600)*1000|floor)
  }}' | collab_request a

echo '{"op":"inbox"}' | collab_request b
OFFER=$(echo '{"op":"task","item":"record-01"}' | collab_request b)
echo "$OFFER" | jq .terms
```

B 核对约定和授权后再执行下面的命令。后续修改使用上一步的完整签名回执。示例里提前保存 `SUBMIT`，这样即使响应丢失也能原样重发。

```bash
ACTIVE=$(echo "$OFFER" | jq -c '{op:"act",commandId:"accept-01",expected:.receipt,action:{type:"accept"}}' |
  collab_request b)
SUBMIT=$(echo "$ACTIVE" | jq -c '{op:"act",commandId:"submit-01",expected:.,action:{
  type:"submit",result:{value:"丝",source:"虚构图录第 1 页"}}}')
echo "$SUBMIT" | collab_request b
```

### 独立复核

```bash
TASK=$(echo '{"op":"task","item":"record-01"}' | collab_request c)
echo "$TASK" | jq -c '{op:"read",expected:.receipt}' | collab_request c
```

C 用自己掌握的独立资料确认来源与值。确认一致才执行批准。发现冲突时改用 `dispute` 并填写 `reason`，需要补正时使用 `return`。

```bash
echo "$TASK" | jq -c '{op:"act",commandId:"approve-01",expected:.receipt,
  action:{type:"approve",digest:.receipt.payload.digest}}' | collab_request c
echo '{"op":"task","item":"record-01"}' | collab_request a
```

一笔任务完成后，重跑请更换条目 ID 和命令 ID。协调端按签名身份和命令 ID 去重。相同内容返回历史回执，变更内容会报 `COMMAND_CONFLICT`。请查询 `task` 判断当前状态，历史回执不会恢复已撤回的权限。

## 跨设备连接

在已有受控私网里，为协调节点使用与访问地址匹配的 HTTPS 证书。下面用示例地址，部署时更换为实际可达地址和文件位置。TLS 证书私钥与协作身份私钥分开保管。跨机客户端应经可信渠道核对 A 的公钥。使用私有证书机构时，在调用命令里指定 CA 文件。

```bash
# A
npm run --silent collab -- serve "$ROOT/a" --host 192.168.1.10 --port 8790 \
  --cert /path/to/server.crt --key /path/to/server.key
# B，在自己的电脑上初始化后，通过可信渠道取得 A 的公钥和给 B 的配对 JSON
npm run --silent collab -- call "$ROOT/b" https://192.168.1.10:8790 "$A" invite-b.json \
  --ca /path/to/ca.crt
```

服务仅允许回环 HTTP 或 HTTPS。TLS 校验证书，应用层复用大厅的 Ed25519 签名并区分签名用途。每次调用先取 30 秒有效的一次性挑战，再签署绑定目标的请求。响应签名绑定调用者及原请求。CLI 输入上限 63 KiB，签名请求上限 64 KiB。请求地址不跟随重定向。

## 行为与边界

|场景|处理方式|
|---|---|
|独立服务|游戏继续由 `npm start` 提供。协作 CLI 不读取游戏快照、账号、Elo 或棋局凭证。数据目录含 `node.id`、`node.pem` 和协调端的 `tasks.sqlite`，请在停服后整目录备份并限制访问。数据库保存明文业务内容。|
|离线收件|重连后以 `{"op":"inbox","after":0}` 拉取当前可见条目，每页至多 50 项。将最后一个 `seq` 用作下一页的 `after`。只提供当前状态，未实现完整离线发件队列。|
|身份与权限|只有协调端能邀请、发布和移除。承接方与复核方必须已配对、范围一致且控制人互异。仅参与者可读取未过期的约定和相应提交。|
|退回与争议|复核方可以批准、退回。参与者都能对已提交版本提起争议，对未决项可发起 `revoke`。理由最长 1024 个 UTF-16 代码单元。撤回后原发起方可以递增约定版本重新发布。|
|任务过期|到期停止正常读取、提交和验收。发起方可通过 `{"op":"withdrawalReceipt","item":"record-01"}` 获取未结项的最新撤回凭据，再发起 `revoke`。|
|移除配对|由 A 调用 `{"op":"remove","peer":"目标公钥"}`。该公钥在该协调端停用，后续调用被拒。已复制的材料无法远程收回。需要换人时先撤回旧约，再指定新身份开约。|
|本地 Agent|使用 [prepareSubmission](../server/src/collab/worker.ts) 为本地回调指定已核准的条目摘要、协调方、范围和允许字段。返回 `null` 可拒绝交付。适配器不会代发请求。调用方负责限制模型成本、检查字段内容、保存待重发请求及发出命令。原始 CLI 直接发送明确提供的 JSON，不会自动脱敏。|
|持久化与重试|同一 SQLite 事务写入状态、回执、命令指纹和收件游标。命令重试能去重，不能保证外部程序只运行一次。示例不发起外部业务操作。|

本阶段为每项任务指定一个协调端。协调端停机期间不能提交，重启后可以继续。开放任务支持首次交付之前的租期和换手。多协调端故障接管、公开市场和跨机策略升级仍待开发。原型中的字段学习只用于隔离实验，不改变实际授权。
