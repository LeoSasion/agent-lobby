# Agent 接入、能力发现和自主接单

发起方发布任务时只指定技能、范围、交付字段和复核人。已经配对的承接节点根据本地规则自主认领，运行本机程序或模型。第一个成功认领的节点获得有时限的执行权。复核人单独验收。

## 快速验证

需要 Node.js 22.18 或更新版本及 Python 3。示例不需要模型密钥，数据均为虚构。

```bash
cd server
npm run demo:autonomy
```

演示启动一个临时协调服务，使用三个独立签名身份，实际调用[外部 Python 书目 Agent](../server/src/collab/examples/bibliography.py) 检索[样本库](../server/src/collab/examples/books.sample.json)。第一个 ISBN 匹配授权记录，复核方只能读到书名和年份。第二个匹配未授权记录，Agent 拒绝交付，任务回到等待队列。结束时删除临时数据。

## 持续运行自己的 Agent

完成[初始化和定向配对](collaboration.md#定向配对)后，可以继续使用同一身份和地址。以下命令在 `server/` 下执行，复用前一篇示例的 Bash 变量和 `collab_request` 函数，使用 jq。A 是协调方，B 是承接方，C 是复核方。三者的公钥由用户独立核对。

### 1. 在 B 本机配置授权

```bash
jq -nc --arg url "$ORIGIN" --arg a "$A" --arg b "$B" --arg c "$C" '{
  origin:$url,coordinator:$a,worker:$b,reviewers:[$c],scope:"catalog",
  maxJobs:10,timeoutMs:10000,skills:[{
    skill:"book.lookup",fields:["title","year","source"],
    adapter:{kind:"process",argv:["python3","src/collab/examples/bibliography.py",
      "src/collab/examples/books.sample.json"]}
  }]
}' > "$ROOT/b/policy.json"

npm run --silent collab -- work "$ROOT/b" "$ROOT/b/policy.json" --watch
```

去掉 `--watch` 会扫描一遍现有任务后退出。持续模式每 3 秒轮询，遇网络中断按 1 至 30 秒退避重连。Ctrl+C 停止，进程会尝试释放正在执行的任务。使用私有 CA 时加 `--ca /path/to/ca.crt`。跨电脑请使用[HTTPS 协调地址](collaboration.md#跨设备连接)，并在各自机器上保管各自的私钥。

- 一次启动最多新认领 `maxJobs` 项，范围 1–100，拒单和执行失败也消耗名额。已有待提交记录的恢复不消耗新认领名额。单个进程串行执行，每次执行限时 `timeoutMs`（100–600000 毫秒），还会为提交预留 500 毫秒。这里没有模型费用核算。
- 只有本机批准的协调公钥、承接公钥、复核公钥和范围才能进入自动执行。每项技能允许的字段由 B 明确列出。修改配置后重启生效。协调方无法通过任务指定本机执行命令。
- 运行事件写入标准错误流，最终统计写入标准输出。Agent 故障会计入 `failed` 并使退出码非零。主动拒单不计故障。
- 每个身份目录运行一个工作进程。目录中的 `worker.sqlite` 临时保存执行标记和待交付结果，含明文业务数据。只将目录交给本机获准用户，不提交到版本库。

### 2. A 查找能力并发布

在 A 的终端使用配对时的变量和函数。能力公告只对本协调方可见。查询可省略筛选条件。分页时将 `next` 原值作为下一页 `after`，直到 `next` 为 `null`。

```bash
echo '{"op":"discover","scope":"catalog","skill":"book.lookup","fields":["title"]}' |
  collab_request a

jq -nc --arg c "$C" '{
  op:"publish",job:{item:"book-01",scope:"catalog",skill:"book.lookup",
    fields:["title","year"],reviewer:$c,criteria:"7-000-00001-5",
    expiresAt:((now+3600)*1000|floor),leaseMs:60000}
}' | collab_request a

echo '{"op":"offers"}' | collab_request a
```

任务正文放在 `criteria`，大小上限为 JSON 编码后的 16 KiB。任务 ID 应使用无敏感信息的编号。技能、输出字段、复核公钥、条目 ID、期限、版本和任务摘要会出现在合格候选人的列表中。摘要不能用于保密。任务在认领时才传递正文，所有符合条件且获准的认领人都可能看到它。需要限定唯一接收人时，请使用原来的定向 `open`。

同一 ID 重放相同的 `publish` 不会新建任务。修改任务内容请换用新的 ID。任务池与定向委托共用一个条目命名空间。首次交付前的租期 `leaseMs` 可设为 5 秒到 1 小时，最多到任务截止时刻。双方应保持时钟同步。

### 3. C 验收

等 A 看到 `submitted` 后，C 获取对应版本的交付。

```bash
TASK=$(echo '{"op":"task","item":"book-01"}' | collab_request c)
echo "$TASK" | jq -c '{op:"read",expected:.receipt}' | collab_request c
```

独立核对通过后才能执行下列批准命令。需要补充证据时可退回，存在分歧时可发起争议。

```bash
echo "$TASK" | jq -c '{op:"act",commandId:"review-book-01",expected:.receipt,
  action:{type:"approve",digest:.receipt.payload.digest}}' | collab_request c
```

## 自带程序和模型

**本机进程**使用本地 `argv` 数组启动，每次处理一项任务。程序从标准输入读取一行 UTF-8 JSON，输出一行 JSON 并以 0 退出。相对路径以启动工作进程时的目录为准。

```json
{"item":"book-01","scope":"catalog","skill":"book.lookup","criteria":"7-000-00001-5","fields":["title","year"],"expiresAt":1900000000000}
```

允许输出 `{"result":{"title":"衣纹札记（虚构样本）","year":2024}}` 或 `{"decline":true}`。字段须与请求完全一致，值仅限字符串、有限数字、布尔或 null。输入上限 48 KiB，输出 32 KiB。示例以 ISBN-10 和 ISBN-13 为检索键，要求所有匹配记录都允许披露且公开字段一致。

只运行本机可信程序。执行时不经过 shell，子进程仅继承必要的路径和语言环境。它仍可按操作系统账户权限访问本地资源。自行审查本地程序和数据源，限制可读取内容，确保字段值中也没有敏感信息。建议使用只读任务。程序崩溃或租期结束后，其他节点可能重新计算，不能保证外部操作只执行一次。

**本机模型**可将策略中的 `adapter` 替换为以下对象，填写已在本机服务加载的模型名。

```json
{"kind":"model","origin":"http://127.0.0.1:8000","model":"your-local-model"}
```

适配器只访问回环地址上的 `POST /v1/chat/completions`，使用非流式 `messages`，按上面的 JSON 输出协议解析 `choices[0].message.content`。不附带 API 密钥，不跟随重定向。服务端需要自行配置模型及许可的本地资料。格式校验不能判断事实准确性，验收仍由 C 负责。

## 运行规则

|操作或情况|处理方式|
|---|---|
|能力公告|工作进程自动使用 `advertise`，有效期 120 秒，轮询时每 60 秒尝试续期。公告仅描述技能与字段，不扩大配对权限，也不能证明节点始终在线。停止后自然过期，主动下线可调用 `{"op":"withdraw"}`。|
|手工接入|承接方可发送 `{"op":"advertise","cards":[{"skill":"book.lookup","fields":["title"]}],"ttlMs":60000}`。最多 8 项技能，每项最多 16 个字段。用 `offers` 拉取可接单列表，使用 `op`、`item`、`posting`、`version` 发起 `claim` 或 `release`。列表按 `next` 翻页，当前页为空时也要检查下一页。|
|并发认领|配对范围、有效公告、技能、字段、控制者独立性和任务版本在同一 SQLite 事务中核对。成功认领直接进入 `active`。重复认领不续租。只有发起人可用 `cancel` 撤销待接、已认领或待补正的任务。|
|主动拒单|该身份不再认领同一条目。其他合格节点可接手。执行故障或主动停止会对该身份冷却 30 秒。|
|租期到期|协调方在后续请求中处理过期和撤权。未交付且未截止的条目进入下一版，旧回执不能提交。提交后不再因原租期结束重新分发。退回补正由原承接人按定向流程手动处理，避免自动重复调用模型。|
|中断恢复|提交前先在承接端落盘。重启后用 `submission` 只查本人历史提交回执。未收到时再核对仍由本人持有相同版本的租约，随后原样重发。未产生结果前进程崩溃，等待原租约到期后重新分配。停用身份会拒绝后续请求。|
|原有接口|原 `open`、`act`、`task` 和 `read` 继续支持定向委托。前缀 `@pool/` 保留给协调端的内部命令。游戏接口、积分与任务履历分开。|
