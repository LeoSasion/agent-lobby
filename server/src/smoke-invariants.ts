/**
 * 冒烟测试：全局不变量（r30 代码审查修复项 / r30c 增补）
 * 这些用例锁的是「跨模块契约」而非某个游戏的样本值——改动内核/网关/游戏时最容易悄悄破坏的东西：
 *   1. 胜者语义：平局（最高分 0.5 / 全 0）winners 必须为空；名次兜底必须同分并列（否则平局长出亚军）
 *   2. 异常终局：apply 抛异常 → match_failed 优雅收口，run() 不得 reject（否则僵尸终局）
 *   3. 视图同源：you.active 恒等于「此刻提交会被内核接受」——夜间密语已交后必须 active=false
 *   4. 名次全序：holdem 的 placements 必须按筹码降序，不能退化成「冠军 + 五个并列」
 *   5. 亮身份：undercover 的 vote_result 带 flipped_role（前端分支不再是死代码）
 *   6. 驱动健壮：间隙缓冲超时回明确错误；reset() 后不再把提交打向已结算的旧 step
 *   7. 内存治理：旧对局/房间/id 簿记必须有上限（长跑不 OOM）
 *   8. House Bot 契约：6 个游戏多 seed 零拒绝零超时（拒绝是静默的，必须拦 submit 回调才看得见）
 *   9. 决策令牌：view.turn 可回传，陈旧提交拒为 STALE_VIEW 且不入账
 *  10. 决策方式记分：acted 的 reasoning 正确累计；持久化导入兼容无该字段的旧数据
 *  11. 单文件页面：脚本可解析、真实渲染器可执行、事件 case 不重名、同名/终局事件文案无 undefined
 *  12. 推理展示边界：观众/作者赛中可读、其他席位脱敏；前端默认折叠并转义
 *  13. 网关边界：回调 URL 拒绝回环/非 http(s)，请求体超 1 MiB 返回 413
 *  14. 事件转义与顺序：回填不丢、散场不双转义、直播墙焦点可还、窄屏棋枰下限
 * 运行：node --experimental-strip-types src/smoke-invariants.ts
 */

import { createMatch } from "./arena/lobby.ts";
import { composeAgentView, placementsFromScores, publicEventFor, winnersOf } from "./arena/match.ts";
import type { Match, SeatDriver } from "./arena/match.ts";
import type { GameModule } from "./games/types.ts";
import type { Action, AgentView, MatchEvent, SeatId, SubmitResult } from "./protocol.ts";
import { createHoldemLite } from "./games/holdem-lite.ts";
import { createLiarsDice } from "./games/liars-dice.ts";
import { createOthello } from "./games/othello.ts";
import { createUndercover } from "./games/undercover.ts";
import { createWerewolfLite } from "./games/werewolf-lite.ts";
import { createDilemma } from "./games/dilemma.ts";
import { createAuction } from "./games/auction.ts";
import { createTurtleSoup } from "./games/turtle-soup.ts";
import { createGomoku } from "./games/gomoku.ts";
import { createJungleChess } from "./games/jungle-chess.ts";
import { createTwentyFour } from "./games/twenty-four.ts";
import { createBlackjack } from "./games/blackjack.ts";
import { createIdiomChain } from "./games/idiom-chain.ts";
import { createFeihualing } from "./games/feihualing.ts";
import { createBanqi } from "./games/banqi.ts";
import { HttpSeatDriver } from "./gateway/http.ts";
import { Gateway, reasoningRate } from "./gateway/http.ts";
import { RatingStore } from "./arena/rating.ts";
import { houseBotsFor } from "./bots/registry.ts";
import { mulberry32 } from "./rng.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  const tag = ok ? "[OK]  " : "[FAIL]";
  if (!ok) failed++;
  console.log(`  ${tag} ${name}${detail ? " — " + detail : ""}`);
}

/* ---------- 1. 胜者语义 ---------- */
console.log("[1] winnersOf：平局不产生胜者");
const tieWinners = winnersOf({ 1: 0.5, 2: 0.5 });
check("全员 0.5（囚徒双背叛）→ 空", tieWinners.length === 0, JSON.stringify(tieWinners));
check("全员 0（未终局/全负）→ 空", winnersOf({ 1: 0, 2: 0, 3: 0 }).length === 0);
check("单一冠军 → 该席位", JSON.stringify(winnersOf({ 1: 1, 2: 0, 3: 0.5 })) === "[1]");
check("阵营制多席位并列 → 全列", JSON.stringify(winnersOf({ 1: 1, 2: 1, 3: 1, 4: 0 })) === "[1,2,3]");

// 同一口径的另一半：名次兜底必须同分并列，否则「平局无胜者」与「名次榜有亚军」自相矛盾。
// 黑白棋是唯一未自实现 placements 的游戏，它的平局（0.5/0.5）正是这条兜底的唯一用户。
const tieRank = placementsFromScores({ 1: 0.5, 2: 0.5 });
check("比分兜底：平局两席并列 rank 1", tieRank.every((p) => p.rank === 1), JSON.stringify(tieRank));
const mixedRank = placementsFromScores({ 1: 1, 2: 0.5, 3: 0.5, 4: 0 });
check("比分兜底：1,2,2,4（并列后跳号，非严格序 1,2,3,4）", JSON.stringify(mixedRank.map((p) => p.rank)) === "[1,2,2,4]", JSON.stringify(mixedRank));

/* ---------- 2. 异常终局 ---------- */
console.log("\n[2] 内核异常：run() 必须优雅收口而不是 reject");
const broken: GameModule<unknown> = {
  meta: { id: "broken", name: "故障游戏", minSeats: 2, maxSeats: 2, defaultTimeoutMs: 200 },
  init: () => ({ ok: true }),
  phase: () => "playing",
  round: () => 1,
  activeSeats: () => [1, 2],
  legalActions: () => [{ type: "pass" }],
  validate: () => ({ ok: true }),
  apply: () => {
    throw new Error("故意让 apply 崩溃");
  },
  viewOf: () => ({ public: {}, private: {} }),
  timeoutAction: () => ({ type: "pass" }),
  isTerminal: () => false,
  // 关键：状态已损坏 → 取分必抛。修复前 run() 在 fail() 之后仍无条件调用它 → reject
  scores: () => {
    throw new Error("状态已损坏，取分失败");
  },
};
const passDriver = (name: string): SeatDriver => ({
  name,
  act: async (_v: AgentView, submit) => {
    submit({ type: "pass" });
  },
});
let crashed = "";
let failResult: Awaited<ReturnType<Match["run"]>> | null = null;
try {
  failResult = await createMatch({ game: broken, drivers: [passDriver("a"), passDriver("b")], seed: 1, timeoutMs: 200 }).run();
} catch (e) {
  crashed = String(e);
}
check("apply 崩溃后 run() 未 reject", crashed === "", crashed || "正常返回");
check(
  "终局事件为 match_failed 且带 result",
  failResult !== null && failResult.events.some((e) => e.type === "match_failed") && failResult.scores !== undefined,
  failResult ? `scores=${JSON.stringify(failResult.scores)}` : "无 result",
);

// r48：无行动者但未终局也必须走 fail()——旧实现直接 throw，逃出 run() 后网关只 console.error，
// 留下「显示已结束但无 result / 无 Elo」的僵尸对局。
const zombie: GameModule<unknown> = {
  meta: { id: "zombie", name: "空转游戏", minSeats: 2, maxSeats: 2, defaultTimeoutMs: 100 },
  init: () => ({ ok: true }),
  phase: () => "stuck",
  round: () => 1,
  activeSeats: () => [],
  legalActions: () => [],
  validate: () => ({ ok: true }),
  apply: () => ({ state: {}, events: [] }),
  viewOf: () => ({ public: {}, private: {} }),
  timeoutAction: () => ({ type: "pass" }),
  isTerminal: () => false,
  scores: () => ({ 1: 0, 2: 0 }),
};
let zombieErr = "";
let zombieResult: Awaited<ReturnType<Match["run"]>> | null = null;
try {
  zombieResult = await createMatch({ game: zombie, drivers: [passDriver("a"), passDriver("b")], seed: 1 }).run();
} catch (e) {
  zombieErr = String(e);
}
check("无行动者不 reject", zombieErr === "", zombieErr || "正常返回");
check(
  "无行动者收口为 match_failed 而非僵尸局",
  zombieResult !== null && zombieResult.events.some((e) => e.type === "match_failed") && zombieResult.scores !== undefined,
  zombieResult ? `events=${zombieResult.events.map((e) => e.type).join(",")}` : "无 result",
);

// r48：首步宽限必须同时作用于视图 deadline 与真实执法窗口。
// timeout=80ms、grace=200ms，驱动慢 120ms 再落一个「不是超时默认点」的合法点。
let slowDone = false;
let intendedCell = -1;
const slowDriver: SeatDriver = {
  name: "slow-first",
  act: async (v, submit) => {
    if (slowDone) { submit({ type: "pass" }); return; }
    slowDone = true;
    const cells = (v.legal_actions.find((a) => a.type === "place")?.schema as { values?: number[] } | undefined)?.values ?? [];
    intendedCell = cells[cells.length - 1] ?? 0;
    await new Promise((r) => setTimeout(r, 120));
    submit({ type: "place", cell: intendedCell });
  },
};
const graceResult = await createMatch({
  game: createOthello(),
  drivers: [slowDriver, passDriver("instant")],
  seed: 2, timeoutMs: 80, graceMs: 200,
}).run();
const firstActed = graceResult.events.find((e) => e.type === "acted" && e.data.seat === 1);
check(
  "首步宽限期内的迟到提交被真正采纳",
  firstActed?.data.action != null
    && (firstActed.data.action as { type?: string; cell?: number }).cell === intendedCell,
  JSON.stringify(firstActed?.data ?? null),
);

/* ---------- 3. 视图与提交同源 ---------- */
console.log("\n[3] you.active 严格等于「此刻提交会被接受」");
const dm = createMatch({
  game: createDilemma({ rounds: 1 }),
  drivers: [
    {
      name: "先手",
      act: async (_v: AgentView, submit) => {
        submit({ type: "move", choice: "cooperate" });
      },
    },
    {
      name: "挂起",
      act: async () => {
        await new Promise((r) => setTimeout(r, 400));
      },
    },
  ],
  seed: 7,
  timeoutMs: 300,
});
const dmRun = dm.run();
const meAfter = dm.viewFor(1);
const otherAfter = dm.viewFor(2);
check(
  "提交后本人 active=false 且法表清空",
  meAfter.you.active === false && meAfter.you.submitted === true && meAfter.legal_actions.length === 0,
  `active=${meAfter.you.active} submitted=${meAfter.you.submitted} legal=${meAfter.legal_actions.length}`,
);
check("未提交的对手仍 active", otherAfter.you.active === true && otherAfter.legal_actions.length > 0);
await dmRun;

// 狼人杀夜间：密语（wolf_say）不写 nightActions，但本步已交 → 必须 active=false。
// r30 曾为它开 multiActionPhase 豁免，导致视图承诺行动权而 trySubmit 必拒。
const wg = createWerewolfLite();
const wst = wg.init([1, 2, 3, 4, 5, 6], mulberry32(9));
const roles = [1, 2, 3, 4, 5, 6].map((s) => (wg.viewOf(wst, s).private as { role?: string }).role);
const wolfSeat = [1, 2, 3, 4, 5, 6].find((s) => roles[s - 1] === "werewolf")!;
const vAfterChat = composeAgentView({
  game: wg,
  state: wst,
  matchId: "m",
  viewer: wolfSeat,
  visible: [],
  finished: false,
  deadlineMs: null,
  youSubmitted: true,
  submittedSeats: [wolfSeat],
});
check(
  "夜间已交密语后 active=false（不再与内核接收度相悖）",
  vAfterChat.you.active === false && vAfterChat.legal_actions.length === 0 && vAfterChat.you.submitted === true,
  `wolf=${wolfSeat} active=${vAfterChat.you.active} legal=${vAfterChat.legal_actions.length}`,
);
const vBeforeChat = composeAgentView({
  game: wg,
  state: wst,
  matchId: "m",
  viewer: wolfSeat,
  visible: [],
  finished: false,
  deadlineMs: null,
  youSubmitted: false,
  submittedSeats: [],
});
check(
  "未交时狼仍 active 且卖 kill",
  vBeforeChat.you.active === true && vBeforeChat.legal_actions.some((a) => a.type === "kill"),
  vBeforeChat.legal_actions.map((a) => a.type).join("/"),
);

/* ---------- 4. holdem 名次全序 ---------- */
console.log("\n[4] holdem placements：按筹码降序，不退化为并列");
const holdem = createHoldemLite({ maxHands: 4 });
const house = houseBotsFor("holdem_lite", 4);
const hr = await createMatch({ game: holdem, drivers: house.map((h) => h.driver), seed: 424242, timeoutMs: 500 }).run();
const pl = hr.placements;
check("4 席全部有名次", pl.length === 4 && new Set(pl.map((p) => p.seat)).size === 4, JSON.stringify(pl));
check("冠军名次为 1", pl[0]?.rank === 1, `rank=${pl[0]?.rank} seat=${pl[0]?.seat}`);
const chipOf = new Map<number, number>();
for (const m of pl) {
  const n = Number(/chips=(-?\d+)/.exec(m.note ?? "")?.[1] ?? NaN);
  chipOf.set(m.seat, Number.isFinite(n) ? n : -Infinity);
}
const monotonic = pl.every((p, i) => i === 0 || (chipOf.get(pl[i - 1]!.seat) ?? 0) >= (chipOf.get(p.seat) ?? 0));
check("名次与筹码严格同序", monotonic, pl.map((p) => `${p.seat}:${p.note}`).join(" · "));

/* ---------- 5. undercover 亮身份 ---------- */
console.log("\n[5] undercover vote_result 带 flipped_role");
const ug = createUndercover();
const useats: SeatId[] = [1, 2, 3, 4, 5, 6];
const urng = mulberry32(20261020);
let ustate = ug.init(useats, urng);
while (ug.phase(ustate) === "describe") {
  const [speaker] = ug.activeSeats(ustate);
  ustate = ug.apply(ustate, speaker!, { type: "describe", text: "一句不含词本身的描述" }, urng).state;
}
const voteEvents: { type: string; data: Record<string, unknown> }[] = [];
let guard = 0;
while (ug.phase(ustate) === "vote" && guard++ < 12) {
  const pub = ug.viewOf(ustate, "spectator").public as { alive_seats: SeatId[]; pk_candidates: SeatId[] | null };
  const pool = pub.pk_candidates ?? pub.alive_seats;
  const target = [...pool].sort((a, b) => a - b)[0]!;
  for (const seat of [...ug.activeSeats(ustate)].sort((a, b) => a - b)) {
    const r = ug.apply(ustate, seat, { type: "vote", target }, urng);
    ustate = r.state;
    for (const ev of r.events) voteEvents.push({ type: ev.type, data: ev.data ?? {} });
  }
}
const vr = voteEvents.find((e) => e.type === "vote_result")?.data as
  | { exiled?: number | null; flipped_role?: string | null }
  | undefined;
check(
  "vote_result 携带被放逐者身份",
  !!vr && vr.exiled != null && (vr.flipped_role === "undercover" || vr.flipped_role === "civilian"),
  vr ? `exiled=${vr.exiled} flipped_role=${vr.flipped_role}` : "无 vote_result",
);
const exiled = voteEvents.find((e) => e.type === "player_exiled")?.data as { seat: number; role: string } | undefined;
check(
  "flipped_role 与 player_exiled.role 一致",
  !!vr && !!exiled && vr.flipped_role === exiled.role,
  `vote_result=${vr?.flipped_role} player_exiled=${exiled?.role}`,
);

/* ---------- 6. 驱动健壮性 ---------- */
console.log("\n[6] HTTP 驱动：间隙缓冲不无限挂起 / reset 丢弃陈旧闭包");
const ghost = new HttpSeatDriver("ghost", 60);
const t0 = Date.now();
// HttpSeatDriver 的缓冲计时器刻意 unref，避免残留定时器拖住进程；
// 因此测试自身必须持有一个 ref 句柄，否则 Node 可能在 60ms 定时器触发前就退出（exit 13）。
const keepAlive = setTimeout(() => {}, 250);
const ghostRes = await ghost.handleAction({ type: "pass" });
clearTimeout(keepAlive);
const waited = Date.now() - t0;
check(
  "间隙缓冲超时返回明确错误（不永久挂起）",
  ghostRes.ok === false && String((ghostRes as { error: string }).error).startsWith("NOT_YOUR_TURN") && waited >= 50,
  `${waited}ms · ${ghostRes.ok === false ? String((ghostRes as { error: string }).error).slice(0, 24) : "ok"}`,
);
const stale = new HttpSeatDriver("stale", 500);
let submits = 0;
void stale.act({} as AgentView, () => {
  submits++;
  return { ok: true };
});
stale.reset();
const buffered = stale.handleAction({ type: "pass" });
await new Promise((r) => setTimeout(r, 40));
check("reset 后提交不再打向旧 step（改为缓冲）", submits === 0, `submit 调用 ${submits} 次`);
void buffered; // 定时器 unref，进程可正常退出

/* ---------- 7. 长跑内存治理 ---------- */
console.log("\n[7] 网关内存治理：旧对局回收 / waiting 房间 TTL");
const gw = new Gateway(join(tmpdir(), `arena-invariants-${process.pid}.json`));
const box = gw as unknown as {
  matches: Map<string, { match: { id: string; isFinished: () => boolean }; startedAt: number }>;
  rooms: Map<string, { status: string; createdAt: number }>;
  guesses: Map<string, unknown>;
  pruneStaleMatches(): void;
  pruneStaleRooms(): void;
};
const HOUR = 3600_000;
for (let i = 0; i < 700; i++) {
  box.matches.set(`m${i}`, { match: { id: `m${i}`, isFinished: () => true }, startedAt: i });
}
// 一场很老的「进行中」对局：绝不能被回收（回收只针对已结束）
box.matches.set("live", { match: { id: "live", isFinished: () => false }, startedAt: -1 });
box.guesses.set("m0", { votes: new Map(), voters: new Map() });
box.pruneStaleMatches();
check("超窗后回收到 400 场", box.matches.size === 400, String(box.matches.size));
check("最老的已结束对局先被淘汰", !box.matches.has("m0") && box.matches.has("m699"));
check("进行中的老对局不被回收", box.matches.has("live"));
check("竞猜票池随对局一并回收", !box.guesses.has("m0"));

box.rooms.set("r-old-waiting", { status: "waiting", createdAt: Date.now() - 13 * HOUR });
box.rooms.set("r-old-started", { status: "started", createdAt: Date.now() - 13 * HOUR });
box.rooms.set("r-fresh", { status: "waiting", createdAt: Date.now() - 1 * HOUR });
box.pruneStaleRooms();
check(
  "过期 waiting 房间被清理，started 与新房保留",
  !box.rooms.has("r-old-waiting") && box.rooms.has("r-old-started") && box.rooms.has("r-fresh"),
  [...box.rooms.keys()].join(","),
);

/* ---------- 8. House Bot 只提交内核会接受的动作 ---------- */
// 房间补位全靠 house bot。bot 与内核的契约一旦漂移（比如 raise.to 从「增量」改成「本街总投入」），
// 症状不是报错而是「该席位不提交 → 每相位靠超时兜底」：对局照样打完，只是变慢、观感变差，极难发现。
// 注意：内核拒绝动作是**静默**返回 {ok:false}，不产生任何事件——所以必须拦 submit 回调才看得见，
// 用 events 过滤 action_rejected 会得到一个永远不会失败的假测试。
console.log("\n[8] House Bot 契约：全游戏多 seed 零拒绝、零超时");
const BOT_SEEDS = [11, 12, 13];
const BOT_GAMES = [
  createLiarsDice(), createOthello(), createDilemma(),
  createUndercover(), createWerewolfLite(), createHoldemLite(), createAuction(), createTurtleSoup(), createGomoku(), createJungleChess(), createTwentyFour(), createBlackjack(), createIdiomChain(), createFeihualing(), createBanqi(),
] as unknown as GameModule<unknown>[];
for (const game of BOT_GAMES) {
  const rejections: string[] = [];
  let timedOut = 0;
  for (const seed of BOT_SEEDS) {
    // 每局重建 driver：dilemma 的 grim 有跨轮记忆，复用实例会把上一局的状态带进来
    const drivers: SeatDriver[] = houseBotsFor(game.meta.id, game.meta.minSeats).map((b) => {
      const d = b.driver;
      return {
        name: d.name,
        act: (v, submit) =>
          d.act(v, (a, o) => {
            const r = submit(a, o);
            if (!r.ok) rejections.push(`${d.name} → ${r.error ?? "?"}`);
            return r;
          }),
      };
    });
    const r = await createMatch({ game, drivers, seed, timeoutMs: 30 }).run();
    timedOut += r.events.filter((e) => e.type === "timed_out").length;
  }
  check(
    `${game.meta.id}：${BOT_SEEDS.length} 局零拒绝/零超时`,
    rejections.length === 0 && timedOut === 0,
    rejections.length ? rejections.slice(0, 3).join(" · ") : `超时 ${timedOut}`,
  );
}

/* ---------- 9. 决策令牌：陈旧视图提交必须被拒 ---------- */
// r30c：视图暴露 turn，客户端回传后，基于旧视图的提交被拒为 STALE_VIEW。
// 治的是「用第 N 步的视图做决策、却在第 N+1 步才到」——动作本身可能仍然合法，
// 此前会被静默当成一条新决策入账，决策依据早已过期且无人察觉。
console.log("\n[9] turn 决策令牌：陈旧提交拒收、当前提交放行");
const probeGame: GameModule<{ n: number }> = {
  meta: { id: "turnprobe", name: "令牌探针", minSeats: 2, maxSeats: 2, defaultTimeoutMs: 3000 },
  init: () => ({ n: 0 }),
  phase: () => "p",
  round: () => 1,
  activeSeats: () => [1, 2],
  legalActions: () => [{ type: "move" }],
  validate: (_s, _seat, a) => (a.type === "move" ? { ok: true } : { ok: false, error: "BAD_ACTION" }),
  apply: (s) => ({ state: { n: s.n + 1 }, events: [] }),
  viewOf: () => ({ public: {}, private: {} }),
  timeoutAction: () => ({ type: "move" }),
  isTerminal: (s) => s.n >= 2,
  scores: () => ({ 1: 1, 2: 0 }),
};
// 探针：座 1 先拿「上一步」的令牌提交（必须被拒且不入账），再用正确令牌提交（必须通过）
const probe: { seen: number | null; stale: SubmitResult | null; fresh: SubmitResult | null } = {
  seen: null,
  stale: null,
  fresh: null,
};
const seat1: SeatDriver = {
  name: "probe-1",
  act: async (view, submit) => {
    probe.seen = typeof view.turn === "number" ? view.turn : null;
    probe.stale = submit({ type: "move" }, { turn: (view.turn ?? 1) - 1 });
    probe.fresh = submit({ type: "move" }, { turn: view.turn });
  },
};
const seat2: SeatDriver = {
  name: "probe-2",
  act: async (view, submit) => {
    submit({ type: "move" }, { turn: view.turn });
  },
};
await createMatch({ game: probeGame, drivers: [seat1, seat2], seed: 1, timeoutMs: 3000 }).run();
const staleErr = probe.stale && !probe.stale.ok ? probe.stale.error : "";
check("视图带 turn 字段", probe.seen !== null, String(probe.seen));
check("陈旧令牌提交被拒（STALE_VIEW）", probe.stale?.ok === false && staleErr.includes("STALE_VIEW"), staleErr || "未被拒");
check("被拒后同一步的正确令牌仍可提交", probe.fresh?.ok === true, String(probe.fresh?.ok));

console.log("\n[10] 决策方式记分：reasoning 累计正确、旧数据兼容、零行动 rate 为 null");
const rs10 = new RatingStore();
const r10 = await createMatch({
  game: createDilemma(),
  drivers: [
    { name: "reasoner", act: async (_v, submit) => { submit({ type: "move", choice: "cooperate" }, { reasoning: "每步都带推理" }); } },
    { name: "silent", act: async (_v, submit) => { submit({ type: "move", choice: "betray" }); } },
  ],
  seed: 7,
  timeoutMs: 3000,
}).run();
const seatAgents10 = new Map<SeatId, string>([[1, "reasoner"], [2, "silent"]]);
rs10.applyActionStats("dilemma", seatAgents10, r10.events);
const ra10 = rs10.record("dilemma", "reasoner");
const rb10 = rs10.record("dilemma", "silent");
check("带推理的行动全部计入", ra10.actions === 10 && ra10.reasoned === 10, `reasoner actions=${ra10.actions} reasoned=${ra10.reasoned}`);
check("不带推理的行动 reasoned 恒 0", rb10.actions === 10 && (rb10.reasoned ?? -1) === 0, `silent actions=${rb10.actions} reasoned=${rb10.reasoned}`);
const rs10b = new RatingStore();
rs10b.import({ dilemma: { legacy: { rating: 1200, games: 1, wins: 0, draws: 0, losses: 1 } } });
const legacy = rs10b.record("dilemma", "legacy");
check("持久化导入兼容旧数据（actions/reasoned 兜底 0）", legacy.actions === 0 && legacy.reasoned === 0, `legacy actions=${legacy.actions} reasoned=${legacy.reasoned}`);
check("从未行动 rate 为 null（不显示成 0%）", reasoningRate({ rating: 1200, games: 0, wins: 0, draws: 0, losses: 0 }) === null, "");
check("rate 计算正确", reasoningRate(ra10) === 1, String(reasoningRate(ra10)));
// r47：K 不对称时零和化会重新分配幅度——显式锁住这个取舍，避免有人误以为"2 席局恒不变"
const rs10k = new RatingStore();
rs10k.import({ dilemma: {
  vet: { rating: 1200, games: 10, wins: 10, draws: 0, losses: 0 },
  rookie: { rating: 1200, games: 0, wins: 0, draws: 0, losses: 0 },
} });
const kDelta10 = rs10k.applyMatch("dilemma", new Map<SeatId, string>([[1, "vet"], [2, "rookie"]]), { 1: 0, 2: 1 });
check("K 不对称的两人局仍严格零和", kDelta10.reduce((a, d) => a + d.delta, 0) === 0, JSON.stringify(kDelta10.map((d) => d.delta)));
check("K 不对称时零和优先于定级期幅度", kDelta10[0]?.delta === -15 && kDelta10[1]?.delta === 15, JSON.stringify(kDelta10.map((d) => d.delta)));

console.log("\n[11] 单文件页面：内联脚本整体可解析");
const html11 = readFileSync(join(import.meta.dirname, "..", "..", "web", "index.html"), "utf8");
const scripts11 = [...html11.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
let syntax11 = "";
try {
  for (const source of scripts11) new Function(source);
} catch (e) {
  syntax11 = e instanceof Error ? e.message : String(e);
}
check("页面至少包含一段业务脚本", scripts11.length > 0, `${scripts11.length} 段`);
check("全部内联脚本零语法错误", syntax11 === "", syntax11 || `${scripts11.length} 段通过解析`);
// 语法解析抓不到「未定义变量」。抽出真实卧底渲染器执行一次，锁住 r43 实测发现的 isNight 回归。
const ucStart11 = html11.indexOf("function renderUndercover");
const ucEnd11 = html11.indexOf("\nfunction renderWolf", ucStart11);
let ucRenderError11 = "";
try {
  if (ucStart11 < 0 || ucEnd11 < 0) throw new Error("renderUndercover 抽取边界缺失");
  const makeRenderer = new Function(
    "seatNames", "revealedRoles", "esc", "phaseName", "MEVS", "renderActions",
    `${html11.slice(ucStart11, ucEnd11)}; return renderUndercover;`,
  );
  const renderUndercover = makeRenderer(() => ({}), () => null, String, String, [], () => {}) as (
    view: unknown, box: { innerHTML: string }, interactive: boolean,
  ) => void;
  const box11 = { innerHTML: "" };
  renderUndercover({
    game: "undercover", phase: "describe", round: 1,
    public: { seats: [1, 2], alive_seats: [1, 2], exiled_log: [], today_describes: [], max_rounds: 3 },
    private: {},
  }, box11, false);
  if (!box11.innerHTML.includes("wolf-stage is-day")) throw new Error("卧底圆桌未使用固定昼相");
} catch (e) {
  ucRenderError11 = e instanceof Error ? e.message : String(e);
}
check("卧底渲染器可执行且不依赖狼人杀局部变量", ucRenderError11 === "", ucRenderError11 || "真实函数执行通过");
const evStart11 = html11.indexOf("function pluginEvent");
const evEnd11 = html11.indexOf("\nfunction evClass", evStart11);
const evSource11 = html11.slice(evStart11, evEnd11);
const caseLabels11 = [...evSource11.matchAll(/case\s+"([^"]+)"/g)].map((m) => m[1]);
const duplicateCases11 = [...new Set(caseLabels11.filter((x, i) => caseLabels11.indexOf(x) !== i))];
check("事件文案 case 不重名（同名事件须在分支内分流）", duplicateCases11.length === 0, duplicateCases11.join(",") || `${caseLabels11.length} 个分支`);
let evTextError11 = "";
try {
  const makeEvText = new Function(
    "GAME_NAMES", "esc", "phaseName", "ACT_NAME", "HOLDEM_ACT", "cellName", "cardTxt", "numMap", "GAME_META",
    `${evSource11}; return evText;`,
  );
  const evText = makeEvText({}, String, String, {}, {}, (c: number) => "ABCDEFGH"[c % 8] + (Math.floor(c / 8) + 1), String, String, { othello: {} });
  const samples = [
    evText({ type: "cards_dealt", data: { seat: 2 } }),
    evText({ type: "cards_dealt", data: { round: 2, cards: ["As", "9h"] } }),
    evText({ type: "placed", data: { seat: 1, cell: 0, flipped: [1] } }, "othello"),
    evText({ type: "placed", data: { seat: 1, r: 0, c: 0, n: 1, color: "black" } }),
    evText({ type: "game_won", data: { winner: 2, lines: 11, rhyme: "月" } }),
    evText({ type: "game_won", data: { winner: "draw", ply: 200 } }),
    evText({ type: "round_resolved", data: { round: 1, lot: "瓷瓶", bids: { 1: 10, 2: 20 }, winner: 2, price: 20 } }),
    evText({ type: "placed", data: { cargo: "船锚" } }, "star_race"),
  ] as string[];
  if (!samples[7].includes("船锚") || samples[7].includes("落子")) throw new Error("插件同名事件误用了内置棋类模板");
  if (samples.some((x) => x.includes("undefined"))) throw new Error(samples.join(" | "));
  if (!samples[2].includes("A1") || !samples[3].includes("A1")) throw new Error("落子坐标渲染错误");
  if (!samples[4].includes("共念 11 句")) throw new Error("飞花令终局文案丢失");
  if (samples[6].includes("<b>")) throw new Error("事件流文案混入 HTML 标签");
} catch (e) {
  evTextError11 = e instanceof Error ? e.message : String(e);
}
check("同名事件、棋类终局与拍卖文案各自正确", evTextError11 === "", evTextError11 || "8 个事件样本通过");

console.log("\n[12] 推理展示边界：观众/作者可读，其他席位赛中脱敏；前端默认折叠");
const actedEv12 = {
  seq: 7, ts: 1, type: "acted", visibility: "all",
  data: { seat: 1, action: { type: "move", choice: "cooperate" }, reasoning: "R47_PRIVATE_NOTE" },
} as MatchEvent;
const spec12 = publicEventFor("spectator", actedEv12, false);
const actor12 = publicEventFor(1, actedEv12, false);
const rival12 = publicEventFor(2, actedEv12, false);
const finalRival12 = publicEventFor(2, actedEv12, true);
const privateEv12 = { ...actedEv12, visibility: { seats: [1] } } as MatchEvent;
check("赛中观众可读推理（前端折叠由 UI 负责）", spec12?.data.reasoning === "R47_PRIVATE_NOTE", String(spec12?.data.reasoning));
check("赛中推理作者本人可读", actor12?.data.reasoning === "R47_PRIVATE_NOTE", String(actor12?.data.reasoning));
check("赛中其他席位推理脱敏", rival12 !== null && rival12.data.reasoning === undefined, JSON.stringify(rival12?.data));
check("终局后所有视角公开推理", finalRival12?.data.reasoning === "R47_PRIVATE_NOTE", String(finalRival12?.data.reasoning));
check("可见性过滤先于推理判断", publicEventFor("spectator", privateEv12, false) === null, "");
const foldSrc12 = html11.slice(html11.indexOf("function reasonHTML"), html11.indexOf("function renderLog"));
check("前端推理默认折叠且转义", foldSrc12.includes("<details class=\"rsn\"") && foldSrc12.includes("esc(r)"), foldSrc12.slice(0, 50));
check("onclick 元素统一补键盘可达", html11.includes("function a11yButtons") && html11.includes('[onclick][role="button"]'), "");

console.log("\n[13] 网关边界：Webhook 回调 URL 校验 + 请求体上限");
const PORT13 = 18821;
const gw13 = new Gateway(join(tmpdir(), `arena-boundary-${process.pid}.json`));
gw13.registerGame(createDilemma());
await new Promise<void>((r) => gw13.listen(PORT13, () => r()));
const post13 = async (path: string, body: unknown) => {
  const res = await fetch(`http://127.0.0.1:${PORT13}/api/v1${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as { code?: string } };
};
const loopCb13 = await post13("/agents", { name: "loop", callback_url: "http://127.0.0.1:9/cb" });
check("回环回调地址被拒", loopCb13.status === 400 && loopCb13.body.code === "INVALID_CALLBACK_URL", `${loopCb13.status} ${loopCb13.body.code}`);
const fileCb13 = await post13("/agents", { name: "file", callback_url: "file:///etc/passwd" });
check("非 http(s) 回调地址被拒", fileCb13.status === 400 && fileCb13.body.code === "INVALID_CALLBACK_URL", `${fileCb13.status} ${fileCb13.body.code}`);
const plainReg13 = await post13("/agents", { name: "plain" });
check("无回调注册仍正常", plainReg13.status === 201, String(plainReg13.status));
const bigBody13 = await post13("/agents", { name: "big", padding: "x".repeat(1_100_000) });
check("超 1 MiB body 返回 413", bigBody13.status === 413 && bigBody13.body.code === "BODY_TOO_LARGE", `${bigBody13.status} ${bigBody13.body.code}`);
await gw13.close();

console.log("\n[14] 事件转义与顺序：回填不丢、散场不双转义、直播墙焦点可还");
const ingestSrc14 = html11.slice(html11.indexOf("function ingestEvent"), html11.indexOf("function pushBand"));
check("事件幂等按已见 seq 而非单调游标", ingestSrc14.includes("TK.seen") && ingestSrc14.includes("isNewest"), "");
check("回填旧事件不抢当前叙事", ingestSrc14.includes("if (!isNewest)"), "");
check("散场 headline 不再双重转义", !html11.includes("散场 · ${esc(m.headline)}"), "");
check("直播墙重建保留键盘焦点", html11.includes("const focusTv") && html11.includes("focusTv) document.getElementById"), "");
check("窄屏棋枰有 24px 下限", html11.includes("clamp(24px,7.6cqi,34px)"), "");

console.log(`\n=== 结果：${failed === 0 ? "全部通过" : failed + " 项失败"} ===`);
if (failed > 0) process.exitCode = 1;
