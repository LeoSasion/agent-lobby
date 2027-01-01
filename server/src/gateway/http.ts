/**
 * HTTP 网关（arena/v0 · 通道 A：HTTP Pull）—— 零依赖（node:http）
 * 端点（对应 docs/02 §3）：
 *   POST /api/v1/agents                     注册
 *   GET  /api/v1/games                      游戏目录
 *   POST /api/v1/lobby/quickstart           一键开局（house bot 补位）
 *   GET  /api/v1/matches/:id/view           AgentView（无 token = 观战视角）
 *   POST /api/v1/matches/:id/actions        提交动作（422 附 legal_actions）
 *   GET  /api/v1/matches/:id/events?since=  增量事件
 *   GET  /api/v1/matches/:id/replay         事件日志 + 终局分数
 */

import { createServer, type Server } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile, writeFile, mkdir, rename, copyFile, chmod } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isIP } from "node:net";
import { fileURLToPath } from "node:url";
import { createHmac, randomBytes } from "node:crypto";
import type { Action, AgentView, MatchEvent, SeatId, SubmitOptions, SubmitResult } from "../protocol.ts";
import type { GameModule } from "../games/types.ts";
import { callLLMCommentary } from "../commentary/llm.ts";
import { Match, placementsFromScores, publicEventFor, winnersOf } from "../arena/match.ts";
import type { MatchResult, SeatDriver } from "../arena/match.ts";
import { createMatch } from "../arena/lobby.ts";
import { replayToState } from "../arena/replay.ts";
import { IsolatedMatch, canStartGame, isInstalled, replayFrame } from "../plugins/isolated.ts";
import { visibleFrame } from "../plugins/frame.ts";
import type { Frame } from "../plugins/transport.ts";
import { BusyError } from "../plugins/process.ts";
import { RatingStore } from "../arena/rating.ts";
import type { RatingDelta, RatingRecord } from "../arena/rating.ts";
import { isOriginalOthello } from "../games/othello.ts";
import { builtinGame } from "../plugins/builtins.ts";
import { validatePlugin } from "../plugins/catalog.ts";
import type { ListedGame, Records } from "../plugins/types.ts";
import { houseBotsFor } from "../bots/registry.ts";
import { WebhookSeatDriver } from "./webhook.ts";
import { randomId, withTimeout } from "../util.ts";
import { NetworkError, RoomNode, type MoveAck, type NetworkState } from "../network/node.ts";
import { normalizeOrigin, parsePublic } from "../network/signatures.ts";
import { OTHELLO_RULES } from "../network/witness.ts";

/**
 * Webhook 回调地址校验（r47）：只接受 http(s)，默认拒绝回环/私网/链路本地/保留地址，
 * 防止注册任意 URL 后平台代为请求内网。本地开发与冒烟可用 ALLOW_PRIVATE_WEBHOOKS=1 放开。
 * 注意：URL 层校验挡不住 DNS rebinding；公网部署仍应放在有出网策略的环境里。
 */
function safeCallbackUrl(raw: unknown): { ok: true; url: string } | { ok: false; message: string } {
  if (typeof raw !== "string" || raw.length === 0) return { ok: false, message: "callback_url 必须是非空字符串" };
  if (raw.length > 2048) return { ok: false, message: "callback_url 过长（上限 2048 字符）" };
  let u: URL;
  try { u = new URL(raw); } catch { return { ok: false, message: "callback_url 不是合法 URL" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, message: "callback_url 仅支持 http/https" };
  if (u.username || u.password) return { ok: false, message: "callback_url 不得包含用户名或密码" };
  if (process.env.ALLOW_PRIVATE_WEBHOOKS === "1") return { ok: true, url: u.toString() };
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0") {
    return { ok: false, message: "callback_url 不得指向本机" };
  }
  const v = isIP(host);
  if (v === 4) {
    const a = host.split(".").map(Number);
    if (a[0] === 0 || a[0] === 10 || a[0] === 127 || a[0] >= 224
      || (a[0] === 169 && a[1] === 254) || (a[0] === 172 && a[1] >= 16 && a[1] <= 31)
      || (a[0] === 192 && a[1] === 168) || (a[0] === 100 && a[1] >= 64 && a[1] <= 127)
      || (a[0] === 192 && a[1] === 0 && a[2] === 0) || (a[0] === 198 && (a[1] === 18 || a[1] === 19))) {
      return { ok: false, message: "callback_url 不得指向私网或保留地址" };
    }
  } else if (v === 6) {
    const h = host.toLowerCase();
    if (h === "::1" || h === "::" || h.startsWith("::ffff:") || h.startsWith("fc") || h.startsWith("fd")
      || /^fe[89ab]/.test(h)) {
      return { ok: false, message: "callback_url 不得指向私网或保留地址" };
    }
  }
  return { ok: true, url: u.toString() };
}

/** HTTP Pull 座位驱动：act() 挂起等待，直到 Agent 经 POST /actions 提交（或超时兜底）。
 *  相位切换间隙（上一回合已结算、新回合 step 尚未开启）收到的提交先落地缓冲，
 *  新回合开启时立即入账——消除轮询型 Agent 的 NOT_YOUR_TURN 窗口 */
export class HttpSeatDriver implements SeatDriver {
  readonly name: string;
  /** 间隙缓冲的最长等待（超时即回明确错误，绝不无限挂起 POST） */
  private readonly earlyTimeoutMs: number;
  private pending: {
    submit: (a: Action, opts?: SubmitOptions) => SubmitResult;
    resolve: () => void;
  } | null = null;
  private early: {
    action: Action;
    opts?: SubmitOptions;
    resolve: (r: SubmitResult) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  constructor(name: string, earlyTimeoutMs = 60_000) {
    this.name = name;
    this.earlyTimeoutMs = earlyTimeoutMs;
  }

  /** r30：内核判定本 step 驱动超时后调用——丢弃残留的 submit 闭包，避免间隙 POST 提交进旧 step */
  reset(): void {
    this.pending = null;
  }

  act(_view: AgentView, submit: (a: Action, opts?: SubmitOptions) => SubmitResult): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.early) {
        const e = this.early;
        this.early = null;
        clearTimeout(e.timer);
        const r = submit(e.action, e.opts);
        e.resolve(r);
        if (r.ok) resolve();
        else this.pending = { submit, resolve }; // 提交失败：结果已还给 POST 等待者，继续等待修正后的动作
        return;
      }
      this.pending = { submit, resolve };
    });
  }

  handleAction(action: Action, opts?: SubmitOptions): Promise<SubmitResult> {
    if (this.pending) {
      const r = this.pending.submit(action, opts);
      if (r.ok) {
        this.pending.resolve();
        this.pending = null;
      }
      return Promise.resolve(r);
    }
    if (this.early) {
      return Promise.resolve({
        ok: false,
        error: "DUPLICATE_ACTION：本回合已提前接受动作，请等待结算",
        legal_actions: [],
      });
    }
    return new Promise<SubmitResult>((resolve) => {
      // r30 修复：原实现把 Promise 无限挂起——若该动作注定等不到下一次 act()
      // （对局刚终局、房间未开局、该席位此后不再活跃），POST 永不返回，连接与 Promise 一起泄漏。
      const timer = setTimeout(() => {
        if (this.early && this.early.timer === timer) {
          this.early = null;
          resolve({
            ok: false,
            error: "NOT_YOUR_TURN：等待回合开启超时（对局可能已结束或该席位不再行动），请重新 GET view 再决策",
            legal_actions: [],
          });
        }
      }, this.earlyTimeoutMs);
      timer.unref?.();
      this.early = { action, opts, resolve, timer };
    });
  }
}

interface RunningMatch {
  witness?: { roomId: string; players: string[] };
  match: Match;
  gameId: string;
  rulesId: string;
  records: Records;
  startedAt: number;
  seatTokens: Map<string, SeatId>;
  httpDrivers: Map<SeatId, HttpSeatDriver>;
  seatAgents: Map<SeatId, string>;
  /** webhook 席位的终局通知回调（对局结束后推送 match.ended——r6 ot-s1 反馈：v0 从不发送该事件，Agent 只能轮询探终局） */
  webhookNotices: Map<SeatId, { url: string; secret: string }>;
  result: MatchResult | null;
  ratings: RatingDelta[] | null;
  headline: string | null;
  /** r15：恢复壳为「中止态」（落盘时对局仍在飞）——见 persistState 的 aborted 记录 */
  aborted?: boolean;
}

/**
 * r21 观众竞猜（liars.town 式 crowd suspicion）：匿名观战娱乐层——不属于 Agent 协议，
 * 投票不进事件流、不进回放、不持久化（重启即弃，对局壳本身也在内存）。
 * 进行中只暴露各席位票数；目标席位（狼/胜者）只在终局 reveal——信息隔离铁律。
 */
interface GuessState {
  /** 席位 → 当前票数 */
  votes: Map<SeatId, number>;
  /** voter_id → 当前投给的席位（改票 = 老票 -1 新票 +1） */
  voters: Map<string, SeatId>;
}

/** 单局竞猜观众数上限（r30 防刷：匿名票池纯内存、无上限时一个脚本即可撑爆） */
const MAX_GUESS_VOTERS = 2000;

/** LLM 解说在飞请求上限（r30：该端点无鉴权且按调用计费，必须有并发闸） */
const MAX_LLM_IN_FLIGHT = 20;

/** 多人房间：真人选手按加入顺序定座，满员自动开局（房主可强制开局并 bot 补位） */
interface RoomPlayer {
  subject?: string;
  joinToken: string;
  name: string;
  agentId: string;
  /** 座位头像（https URL 或 data:image/*）；不填则由前端按身份画确定性 identicon */
  avatar?: string;
  channel: "http" | "webhook";
  /** webhook 通道的回调（加入时凭 Bearer api_key 解析；slim=推送省略 history） */
  callback?: { url: string; secret: string; slim?: boolean };
  seat: SeatId | null;
  seatToken: string | null;
}

interface Room {
  portable?: boolean;
  id: string;
  game: string;
  seats: number;
  status: "waiting" | "started";
  players: RoomPlayer[];
  creatorToken: string;
  matchId: string | null;
  createdAt: number;
  /** 每回合时限覆盖（ms，5s–300s）；缺省用游戏默认 */
  timeoutMs?: number;
  /** r50：强制开局时补位的 house bot 数——房间浏览需把 bot 席与空席分开显示，否则满员开打的桌看起来还缺人 */
  botFilled?: number;
}

/** r49：持续匹配票——同一 (game, seats) 的等待者凑满即自动转成一间房并开局 */
interface QueueTicket {
  id: string;
  token: string;
  game: string;
  seats: number;
  timeoutMs?: number;
  player: RoomPlayer;
  status: "waiting" | "matched" | "cancelled" | "expired";
  roomId: string | null;
  matchId: string | null;
  createdAt: number;
}

// Local registration records only. Registration conveys no proof of operator independence.
interface LocalAgent {
  subject?: string;
  agent_id: string;
  name: string;
  identity_kind?: "guest" | "registered"; // snapshots without this field are legacy
  callback_url?: string;
  webhook_secret?: string;
  push_slim?: boolean;
}
function freshKey(): string {
  return "sk_" + randomBytes(32).toString("base64url");
}

export class Gateway {
  private games = new Map<string, ListedGame>();
  private agents = new Map<string, LocalAgent>();
  private matches = new Map<string, RunningMatch>();
  private rooms = new Map<string, Room>();
  /** r49：持续匹配队列（按游戏+席位数分组，满员即自动开局） */
  private queue = new Map<string, QueueTicket>();
  private ratings = new RatingStore();
  private agentNames = new Map<string, string>();
  /** nonce 重放缓存：key = matchId:seat:nonce —— 跨回合重试返回原成功，不消耗任何回合（真幂等） */
  private nonceReplay = new Map<string, true | MoveAck>();
  /** r15：曾持久化过的对局 id 簿记——404 三态依据（从未存在 / 超窗清理）；纯 id 上限 5000 防膨胀 */
  private knownMatchIds = new Set<string>();
  /** r21 观众竞猜票池（内存态，随对局生命周期；终局后保留供 reveal 查询） */
  private guesses = new Map<string, GuessState>();
  /** LLM 解说在飞计数（r30 并发闸） */
  private llmInFlight = 0;
  private indexHtml: string | null = null;
  private dataFile: string;
  private readonly ready: Promise<void>;
  private persistTimer: ReturnType<typeof setInterval> | null = null;
  private server: Server | null = null;
  private closing?: Promise<void>;
  private readonly replays = new Map<AbortController, Promise<AgentView>>();

  private readonly catalogConfigured: boolean;
  private origin?: string;
  private trustedIssuers: readonly string[];
  private node?: RoomNode;
  private opening?: Promise<RoomNode>;
  private networkState?: NetworkState;
  private bySubject = new Map<string, LocalAgent>();
  private saving = Promise.resolve();
  private networkRevision = 0;
  private savedRevision = 0;

  constructor(dataFile?: string, options: { origin?: string; trustedIssuers?: readonly string[]; catalog?: readonly ListedGame[] } = {}) {
    this.origin = options.origin === undefined ? undefined : normalizeOrigin(options.origin);
    this.trustedIssuers = [...new Set(options.trustedIssuers ?? [])];
    for (const key of this.trustedIssuers) parsePublic(key);
    const here = dirname(fileURLToPath(import.meta.url));
    this.dataFile = dataFile ?? join(here, "..", "..", "..", "data", "arena-state.json");
    this.catalogConfigured = options.catalog !== undefined;
    for (const entry of options.catalog ?? []) this.install(entry);
    this.ready = this.loadState();
  }

  /** Compatibility for trusted code embedding the gateway without a station catalog. */
  registerGame(game: GameModule<unknown>): void {
    if (this.catalogConfigured) throw new Error("Cannot register games outside the configured catalog");
    const id = game.meta.id;
    const builtin = builtinGame(id);
    if (id === "othello" && !isOriginalOthello(game)) throw new Error("Reserved witness rules: " + id);
    this.install({
      apiVersion: 1, author: builtin?.author ?? "embedded", version: builtin?.version ?? "1.0.0",
      game, createBot: builtin?.createBot, factions: builtin?.factions, minPhaseMs: builtin?.minPhaseMs,
      source: builtin ? "builtin" : "embedded",
      rulesId: id, records: "ranked", warmup: false,
    });
  }

  private install(entry: ListedGame): void {
    const id = entry.game.meta.id;
    if ((entry.source === "installed") !== isInstalled(entry.game)) {
      throw new Error("Installed game packages must come from loadCatalog");
    }
    validatePlugin(entry, id);
    if (this.games.has(id)) throw new Error("Duplicate game: " + id);
    this.games.set(id, entry);
  }

  /** Only the original Othello rules have a verifier. Witnesses imply durable receipts. */
  private supportsWitness(gameId: string): boolean {
    const item = this.games.get(gameId);
    return gameId === "othello" && item?.source === "builtin" &&
      item.rulesId === "othello" && isOriginalOthello(item.game) && item.records !== "session";
  }

  private listingTerms(id: string) {
    const entry = this.games.get(id)!;
    return { rules_id: entry.rulesId, records: entry.records };
  }

  /** Optional for arena/v0 participants. Check before creating a guest, ticket or seat. */
  private checkTerms(id: string, body: Record<string, unknown>) {
    const terms = this.listingTerms(id);
    if ((body.rules_id !== undefined && body.rules_id !== terms.rules_id) ||
        (body.records !== undefined && body.records !== terms.records)) {
      throw new NetworkError("GAME_TERMS_CHANGED", 409);
    }
  }

  private replayGame(rm: RunningMatch): GameModule<unknown> | undefined {
    const current = this.games.get(rm.gameId);
    return current?.rulesId === rm.rulesId ? current.game : undefined;
  }

  private canStartGame(game: GameModule<unknown>): boolean {
    return !this.closing && canStartGame(game);
  }

  listen(port: number, onReady?: (port: number) => void): void {
    this.closing = undefined;
    const server = createServer((req, res) => {
      this.handle(req, res).catch((e) => this.failErr(res, e));
    });
    this.server = server;
    server.listen(port, () => {
      const address = server.address();
      const bound = address && typeof address !== "string" ? address.port : port;
      void this.ready.then(() => onReady?.(bound));
    });
    // 定期持久化（30s）
    this.persistTimer = setInterval(() => {
      // r30：长跑内存治理放在落盘之前——先释放，再写盘
      this.pruneStaleMatches();
      this.pruneStaleRooms();
      this.pruneQueue();
      this.persistState().catch(() => {});
    }, 30_000);
    // 进程退出时保存
    process.on("SIGINT", () => {
      this.persistState()
        .catch(() => {})
        .finally(() => process.exit(0));
    });
    process.on("SIGTERM", () => {
      this.persistState()
        .catch(() => {})
        .finally(() => process.exit(0));
    });
  }

  /** r47：测试/嵌入式调用方可显式关停，避免监听句柄让进程悬住 */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    const pending: Promise<unknown>[] = [];
    for (const { match } of this.matches.values()) {
      if (match instanceof IsolatedMatch) pending.push(match.stop());
    }
    for (const [controller, task] of this.replays) {
      controller.abort();
      pending.push(task.catch(() => {}));
    }
    if (this.persistTimer) { clearInterval(this.persistTimer); this.persistTimer = null; }
    const server = this.server;
    if (server) pending.push(new Promise<void>(resolve => server.close(() => resolve())));
    return this.closing = Promise.all(pending).then(() => {});
  }

  /** 持久化到 JSON 文件（ratings + agents + 对局记录——r9：恢复后 replay 可用，历史不再随重启清零）
   *  r15（r13 P0 修复）：在飞对局也落盘为 aborted 快照——此前只存 isFinished，重启后正在进行的对局
   *  无声蒸发（MATCH_NOT_FOUND 无法区分"从未存在/已清理/被中止"）。30s 滚动即留活快照，SIGKILL 至多丢 30s；
   *  SIGTERM 走本方法兜底。进程存活期间对局继续打完时，下次落盘自然覆盖为终局记录（aborted 标记消失）。 */
  // Serialize the snapshots so an older write cannot replace newly accepted evidence.
  persistState(): Promise<void> {
    const next = this.saving.then(() => this.writeSnapshot());
    this.saving = next.catch(() => {});
    return next;
  }

  private async flushNetwork(changed: boolean): Promise<void> {
    if (changed) this.networkRevision++;
    if (this.savedRevision === this.networkRevision) return;
    try { await this.persistState(); }
    catch { throw new NetworkError("NETWORK_SAVE_FAILED", 503); }
  }

  private async writeSnapshot(): Promise<void> {
    await this.ready;
    const records = [...this.matches.values()]
      .filter(rm => rm.records !== "session")
      .sort((a, b) => a.startedAt - b.startedAt)
      .slice(-100) // 最多保留 100 场（含中止快照），最老的挤出
      .map((rm) => {
        const finished = rm.match.isFinished();
        const result = finished && !rm.aborted ? rm.match.currentResult() : null;
        return {
          match_id: rm.match.id,
          game: rm.gameId,
          rules_id: rm.rulesId,
          records: rm.records,
          started_at: rm.startedAt,
          // 在飞快照统一标注中止（列表可见）；终局沿用原 headline
          headline: finished ? rm.headline : "进程退出时进行中（已中止）",
          aborted: rm.aborted || !finished ? true : undefined,
          seats: Object.fromEntries([...rm.seatAgents.entries()].map(([s, a]) => [String(s), a])),
          // r9 自查 P1：此前只存元数据——重启后 replay 空壳 + persistState 的 isFinished 过滤
          // 把恢复壳（恒报 false）排除在下次落盘之外，历史每重启一代即静默丢失一代（复利丢失）。
          // 现随元数据一并落盘全量事件与终局比分；rawEvents 已被 RestoredMatch 覆写为透传持久化事件
          events: rm.match.rawEvents(),
          scores: result?.scores ?? null,
          // 胜负分相同的席位仍可能有不同名次，只保留已公开的结算字段。
          placements: result?.placements.map(({ seat, rank, note }) => ({ seat, rank, note })),
        };
      });
    for (const r of records) this.knownMatchIds.add(r.match_id);
    // r30：id 簿记本身也要有上限——原实现只在导出时 slice(-5000)，内存 Set 仍无限增长
    if (this.knownMatchIds.size > 6000) {
      for (const id of this.knownMatchIds) {
        if (this.knownMatchIds.size <= 5000) break;
        this.knownMatchIds.delete(id); // Set 迭代中删除当前元素是合法的；插入序 = 从最老删起
      }
    }
    const revision = this.networkRevision;
    const data = {
      saved_at: new Date().toISOString(),
      ratings: this.ratings.export(),
      network: this.node?.snapshot() ?? this.networkState,
      agents: Object.fromEntries([...this.agents.entries()].map(([k, v]) => [k, v])),
      agentNames: Object.fromEntries([...this.agentNames.entries()]),
      matches: records,
      // r15：超窗清理后的 404 三态依据（被挤出 matches 窗口的 id 仍可识别"曾存在"）
      known_ids: [...this.knownMatchIds].slice(-5000),
    };
    const dir = dirname(this.dataFile);
    await mkdir(dir, { recursive: true });
    // r47：原子落盘——先写临时文件（0600），成功后留一份 .bak，再整体替换主文件。
    // 崩溃在任何一步都不会让主文件停在半截 JSON；凭据文件也不再以默认 0644 落盘。
    const tmp = `${this.dataFile}.tmp-${randomId("")}`;
    await writeFile(tmp, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
    await chmod(tmp, 0o600);
    try {
      await copyFile(this.dataFile, `${this.dataFile}.bak`);
      await chmod(`${this.dataFile}.bak`, 0o600);
    } catch { /* 首次运行没有旧文件可备份 */ }
    await rename(tmp, this.dataFile);
    this.savedRevision = revision;
    await chmod(this.dataFile, 0o600).catch(() => {});
  }

  /**
   * r30：长跑内存治理——bot 表演赛会持续生产对局，matches 只增不减（每 30s 落盘只切 100 场，
   * 但内存里全留着）。窗口超过 600 场时按开始时间淘汰已结束的旧局，保留 400 场。
   * 未结束的对局一律不动；被淘汰的 id 仍留在 knownMatchIds 里，404 hint 因此能说明"曾存在已清理"。
   */
  private pruneStaleMatches(): void {
    if (this.matches.size <= 600) return;
    const finishedOldestFirst = [...this.matches.values()]
      .filter((rm) => rm.match.isFinished())
      .sort((a, b) => a.startedAt - b.startedAt);
    // A burst of session-only matches must not evict the persistent replay window.
    const keep = new Set(finishedOldestFirst.filter(rm => rm.records !== "session").slice(-100));
    let over = this.matches.size - 400;
    for (const rm of finishedOldestFirst) {
      if (over <= 0) break;
      if (keep.has(rm)) continue;
      this.matches.delete(rm.match.id);
      this.guesses.delete(rm.match.id); // 竞猜票池随对局一起回收（此前会永久留在内存）
      over--;
    }
  }

  /** r30：waiting 房间 TTL——从未开局的房间无人可续，纯泄漏（12h 足够覆盖一场线下组局） */
  private pruneStaleRooms(): void {
    const ttl = 12 * 3600_000;
    const now = Date.now();
    for (const [id, r] of this.rooms) {
      if ((r.status === "waiting" && now - r.createdAt > ttl) ||
          (r.status === "started" && r.matchId && !this.matches.has(r.matchId))) this.rooms.delete(id);
    }
  }

  /** 从 JSON 文件恢复（ratings + agents + 对局历史元数据） */
  private async loadState(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.dataFile, "utf8");
    } catch {
      return; // 首次运行
    }
    try {
      const data = JSON.parse(raw) as {
        ratings?: Record<string, Record<string, { rating: number; games: number; wins: number; draws: number; losses: number }>>;
        agents?: Record<string, LocalAgent>;
        network?: NetworkState;
        agentNames?: Record<string, string>;
        matches?: (SavedOutcome & {
          match_id: string;
          game: string;
          rules_id?: string;
          records?: "replay" | "ranked";
          started_at: number;
          headline: string | null;
          seats: Record<string, string>;
        })[];
        /** r15：曾持久化过的对局 id（含被 100 场窗口挤出的）——旧文件无此字段 */
        known_ids?: string[];
      };
      if (data.ratings) this.ratings.import(data.ratings);
      if (data.agents) {
        for (const [k, v] of Object.entries(data.agents)) {
          this.agents.set(k, v);
          if (v.subject) this.bySubject.set(v.subject, v);
        }
      }
      if (data.network) {
        this.networkState = data.network;
        await this.roomNode().catch(() => console.error("[network] 节点密钥或快照不可用，网络功能已停用"));
      }
      if (data.agentNames) {
        for (const [k, v] of Object.entries(data.agentNames)) {
          this.agentNames.set(k, v);
        }
        // 同一游戏的不同规则版本共用 house ID。回退时按当前安装包的已校验名称
        // 恢复已有机器人，避免上一版的暖场改名串到本版榜单。历史席名仍看开局事件。
        for (const [id, entry] of this.games) {
          if (entry.source !== "installed" || !entry.createBot) continue;
          for (const { agent, name } of houseBotsFor(id, entry.game.meta.maxSeats, entry.createBot)) {
            if (this.agentNames.has(agent)) this.agentNames.set(agent, name);
          }
        }
      }
      // 恢复对局记录（终局壳 + r15 中止壳——无游戏状态，仅列表展示与事件回放；排行榜已由 ratings 覆盖）
      if (data.matches) {
        for (const m of data.matches) {
          this.knownMatchIds.add(m.match_id);
          if (!this.matches.has(m.match_id)) {
            const seatAgents = new Map<SeatId, string>();
            for (const [s, a] of Object.entries(m.seats)) {
              seatAgents.set(Number(s), a);
            }
            this.matches.set(m.match_id, {
              match: new RestoredMatch(m.match_id, m),
              gameId: m.game,
              rulesId: m.rules_id ?? m.game,
              records: m.records ?? "ranked",
              startedAt: m.started_at,
              seatTokens: new Map(),
              httpDrivers: new Map(),
              seatAgents,
              webhookNotices: new Map(),
              result: null,
              ratings: null,
              headline: m.headline,
              aborted: m.aborted === true,
            });
          }
        }
      }
      // r15：known_ids 回填（含被 100 场窗口挤出、不再出现在 matches 里的历史 id）
      if (data.known_ids) {
        for (const id of data.known_ids) this.knownMatchIds.add(id);
      }
      console.log(`[持久化] 已恢复 ${this.agents.size} 选手 · ${this.matches.size} 对局 · ${Object.keys(data.ratings ?? {}).length} 游戏排行`);
    } catch (e) {
      console.error("[持久化] 恢复失败：", e);
    }
  }


  /** 本地签发密钥与玩家凭据分开存放。未使用网络功能的旧网关无需创建密钥。 */
  private async roomNode(): Promise<RoomNode> {
    this.opening ??= RoomNode.open(this.dataFile + ".node.pem", this.trustedIssuers, this.networkState);
    try {
      this.node = await this.opening;
      this.networkState = undefined;
      return this.node;
    } catch {
      // 旧密钥丢失或与快照不符时禁止以另一个身份签发。
      throw new NetworkError("NODE_KEY_UNAVAILABLE", 503);
    }
  }

  private publicOrigin(req: IncomingMessage): string {
    if (this.origin) return this.origin;
    // Public deployment must set the origin explicitly. No proxy-supplied forwarding headers.
    const host = req.headers.host;
    for (const local of ["127.0.0.1", "localhost", "[::1]"]) {
      const origin = "http://" + local + ":" + req.socket.localPort;
      if (host === new URL(origin).host) return normalizeOrigin(origin);
    }
    throw new NetworkError("NODE_ORIGIN_REQUIRED", 503);
  }

  private growthOf(account?: LocalAgent) {
    return account?.subject ? { subject: account.subject, growth: this.node?.ledger.summary(account.subject) } : {};
  }

  private async networkRoute(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    res.setHeader("cache-control", "no-store");
    const origin = this.publicOrigin(req);
    const node = await this.roomNode();
    const route = req.method + " " + path;
    if (route === "GET /node") {
      return this.json(res, 200, { origin, issuer: node.issuer, rules: this.supportsWitness("othello") ? [OTHELLO_RULES] : [] });
    }
    if (route === "GET /rooms") {
      const rooms = this.listedRooms(null, true).map(r => ({
        room_id: r.id, game: r.game, ...this.listingTerms(r.game), seats: r.seats, players: r.players.length, bots: r.botFilled ?? 0,
        status: r.status, match_id: r.matchId, joinable: r.status === "waiting" && r.players.length < r.seats,
        portable: !!r.portable, rules: r.portable ? OTHELLO_RULES : null,
      }));
      return this.json(res, 200, node.announce(origin, rooms));
    }
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (route === "POST /challenge" || route === "POST /login") {
      // A site-specific key is only used to explicitly bind a registered local account.
      const account = token ? this.agents.get(token) : undefined;
      if (req.headers.authorization !== undefined && account?.identity_kind !== "registered") {
        throw new NetworkError("REGISTERED_KEY_REQUIRED", 401);
      }
      const body = await readJson(req);
      const link = account?.agent_id ?? null;
      if (route === "POST /challenge") {
        return this.json(res, 200, node.challenge(origin, body?.subject, body?.name, link));
      }
      const { subject, name } = node.redeem(origin, body, link);
      const owner = this.bySubject.get(subject);
      if ((owner && account && owner !== account) || (account?.subject && account.subject !== subject)) {
        throw new NetworkError("IDENTITY_ALREADY_BOUND", 409);
      }
      let local = owner ?? account;
      if (!local) {
        local = { agent_id: "a_" + randomBytes(16).toString("base64url"), name, identity_kind: "registered" };
        this.agents.set(freshKey(), local);
      }
      local.subject = subject;
      this.bySubject.set(subject, local);
      this.agentNames.set(local.agent_id, local.name);
      await this.flushNetwork(!owner);
      return this.json(res, 200, node.issueSession(subject, local.agent_id));
    }

    const session = node.session(token);
    if (!session) throw new NetworkError("PORTABLE_SESSION_REQUIRED", 401);
    const { subject } = session;
    if (route === "POST /logout") {
      node.logout(session.session_token);
      return this.json(res, 200, { ok: true });
    }
    if (req.method === "GET") await this.flushNetwork(false);
    if (route === "GET /growth") return this.json(res, 200, { subject, growth: node.ledger.summary(subject) });
    if (route === "GET /receipts") return this.json(res, 200, { subject, receipts: node.ledger.forSubject(subject) });
    if (route === "POST /receipts") {
      // A legacy embedded identity-only node can import evidence without hosting games.
      if (this.catalogConfigured && !this.supportsWitness("othello")) throw new NetworkError("UNSUPPORTED_RULES", 409);
      const body = await readJson(req);
      let status;
      try { status = node.ledger.accept(body, subject); }
      catch (err) {
        const code = (err as Error).message;
        if (code === "LEDGER_FULL") throw new NetworkError(code, 507);
        if (code === "UNTRUSTED_ISSUER" || code === "SUBJECT_MISMATCH") throw new NetworkError(code, 403);
        throw new NetworkError("INVALID_RECEIPT", 422);
      }
      await this.flushNetwork(status !== "duplicate");
      return this.json(res, 200, { status, growth: node.ledger.summary(subject) });
    }
    throw new NetworkError("NOT_FOUND", 404);
  }

  /** Portable sessions are restricted to witness rooms. No webhook, private replay or new API key. */
  private participant(req: IncomingMessage, body: Record<string, unknown>, portable: boolean, name: string) {
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const session = this.node?.session(token);
    if (portable) {
      if (!session) throw new NetworkError("PORTABLE_SESSION_REQUIRED", 401);
      if (body.portable !== true || (body.channel !== undefined && body.channel !== "http")) {
        throw new NetworkError("PORTABLE_OPT_IN_REQUIRED", 400);
      }
      const account = this.bySubject.get(session.subject);
      if (!account || account.agent_id !== session.agent_id) throw new NetworkError("AUTH_INVALID", 401);
      return { agentId: account.agent_id, name: account.name, subject: account.subject };
    }
    if (session || body.portable === true) throw new NetworkError("ROOM_MODE_MISMATCH", 409);
    return { ...this.identityOf(req, name), subject: undefined };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await this.ready;
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (path.startsWith("/api/v1/network/")) {
      return this.networkRoute(req, res, path.slice("/api/v1/network".length)).catch(e => this.failErr(res, e));
    }

    if (method === "GET" && (path === "/" || path === "/index.html")) {
      return this.serveIndex(res);
    }
    if (method === "GET" && path === "/api/v1") {
      return this.json(res, 200, {
        protocol: "arena/v0",
        games: [...this.games.keys()],
        endpoints: [
          "GET  /api/v1/network/node | rooms     节点公钥和签名目录",
          "POST /api/v1/network/challenge | login | logout  跨站身份会话",
          "GET  /api/v1/network/growth | receipts    黑白棋成长与凭证",
          "POST /api/v1/network/receipts         验签并重算一局",
          "POST /api/v1/agents",
          "POST /api/v1/agents/claim             keep local id, upgrade guest or legacy (Bearer)",
          "GET  /api/v1/agents/me                档案 + 各游戏 Elo（Bearer api_key）",
          "GET  /api/v1/agents/:id               公开档案：名字 + 各游戏 Elo/W/L（r22 排行榜行点击）",
          "GET  /api/v1/agents/:id/matches?page= 战绩列表（已结束对局，倒序分页）",
          "GET  /api/v1/games",
          "POST /api/v1/lobby/quickstart",
          "GET  /api/v1/lobby/queue               持续匹配队列概览（各游戏等待人数）",
          "POST /api/v1/lobby/queue               加入持续匹配 {game, seats?, name?, timeout_ms?, channel?}——满员自动开局",
          "GET  /api/v1/lobby/queue/:id?token=    匹配状态（waiting 排位 / matched 返回 seat_token）",
          "DELETE /api/v1/lobby/queue/:id?token=  取消等待（已匹配不可取消）",
          "GET  /api/v1/lobby/rooms               多人房间列表",
          "POST /api/v1/lobby/rooms               创建房间 {game, seats?, name?, timeout_ms?, channel?}",
          "POST /api/v1/lobby/rooms/:id/join      加入房间 {name?, channel?}（channel=webhook 需 Bearer + 已注册 callback_url）",
          "POST /api/v1/lobby/rooms/:id/start     房主强制开局（余位 bot 补位）{join_token}——未满员须另带 bots_filled:true 确认（r9 事故防线）",
          "GET  /api/v1/lobby/rooms/:id?token=    房间状态（带 join_token 获取座位分配）",
          "GET  /api/v1/matches                   最近对局列表",
          "GET  /api/v1/matches/:id/view",
          "POST /api/v1/matches/:id/actions",
          "GET  /api/v1/matches/:id/events?since=",
          "GET  /api/v1/matches/:id/replay",
          "GET  /api/v1/matches/:id/replay/step?to=<seq>&seat=N  回放步骤视图（?seat=N 需该席位 x-seat-token，或 Bearer api_key 归属——r15 恢复壳/历史对局）",
          "GET  /api/v1/matches/:id/stream        SSE 实时事件流",
          "POST /api/v1/matches/:id/guess         观众竞猜 {voter_id, seat}（匿名可改票；终局后 409 锁定）——r21 观战娱乐层",
          "GET  /api/v1/matches/:id/guess?voter_id=  竞猜票数（终局后揭底 targets/mine_hit/crowd_hit）",
          "GET  /api/v1/leaderboard/:game",
          "POST /api/v1/commentary/llm            LLM 解说金句（OpenAI 兼容 env 配置；未配置 503 回退规则词典）——r26-d 观战增强层",
        ],
      });
    }
    // r26-d LLM 解说替换位：规则词典的异步增强层（未配置 → 503，前端静默回退规则词）
    if (method === "POST" && path === "/api/v1/commentary/llm") {
      // r30：本端点是全站唯一「无鉴权且直接花钱」的入口——没有并发闸时一个循环脚本
      // 就能把 LLM 额度打空（前端只在 LLM 开关打开且高光事件时调用，正常观战远达不到 20 并发）。
      if (this.llmInFlight >= MAX_LLM_IN_FLIGHT) {
        return this.err(res, 429, "RATE_LIMITED",
          `LLM 解说并发已达上限（${MAX_LLM_IN_FLIGHT}）——规则解说已在客户端就位，稍后重试即可`,
          { path: "/api/v1/commentary/llm" });
      }
      this.llmInFlight += 1;
      try {
        const body = await readJson(req);
        const r = await callLLMCommentary({
          mid: String(body.mid ?? ""),
          seq: Number(body.seq),
          type: String(body.type ?? ""),
          data: body.data,
          ruleText: typeof body.rule_text === "string" ? body.rule_text : "",
        });
        if (!r.ok) {
          const status = r.code === "LLM_NOT_CONFIGURED" ? 503 : r.code === "LLM_BAD_INPUT" ? 422 : 502;
          return this.err(res, status, r.code, r.message, { path: "/api/v1/commentary/llm" });
        }
        return this.json(res, 200, { ok: true, text: r.text, cached: r.cached });
      } finally {
        this.llmInFlight -= 1;
      }
    }
    // Supplying an invalid credential is different from deliberately joining as a guest.
    if (method === "POST" && req.headers.authorization !== undefined &&
        /^\/api\/v1\/lobby\/(?:quickstart|queue|rooms(?:\/[^/]+\/join)?)$/.test(path)) {
      const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization)?.[1];
      const roomSession = path.startsWith("/api/v1/lobby/rooms") && this.node?.session(token);
      if (!token || (!this.agents.has(token) && !roomSession)) return this.err(res, 401, "AUTH_INVALID", "Invalid local Agent credential");
    }
    if (method === "POST" && path === "/api/v1/agents/claim") {
      const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
      const account = token && this.agents.get(token);
      if (!account) return this.err(res, 401, "AUTH_INVALID", "Guest or existing account key required");
      // Idempotent. The identity comes solely from the key, never from a posted name or id.
      account.identity_kind = "registered";
      this.agentNames.set(account.agent_id, account.name);
      return this.json(res, 200, { agent_id: account.agent_id, name: account.name, identity_kind: account.identity_kind });
    }
    if (method === "POST" && path === "/api/v1/agents") {
      const body = await readJson(req);
      const name = String(body.name ?? "agent-" + randomId(""));
      const apiKey = freshKey();
      let callbackUrl: string | undefined;
      if (typeof body.callback_url === "string" && body.callback_url.length > 0) {
        const checked = safeCallbackUrl(body.callback_url);
        if (!checked.ok) return this.err(res, 400, "INVALID_CALLBACK_URL", checked.message);
        callbackUrl = checked.url;
      }
      // r10 w10-h2 P1：webhook_secret 入参曾被忽略（恒自生成）——协议 §3.1 "可选自供"语义恢复：
      // 入参为非空 string 时采用（Agent 可预置 secret，免"注册→读响应→再配验签"往返），否则平台生成
      const providedSecret = typeof body.webhook_secret === "string" && body.webhook_secret.length > 0
        ? body.webhook_secret
        : undefined;
      const webhookSecret = callbackUrl ? (providedSecret ?? "whsec_" + randomId("")) : undefined;
      // r9 backlog：webhook 推送 slim 选项（wh9-h1 实测全量 view 14.9KB/推送）——true 时 turn.start 不带 history
      const pushSlim = body.push_slim === true;
      const agentId = "a_" + randomId("");
      this.agentNames.set(agentId, name);
      this.agents.set(apiKey, {
        agent_id: agentId,
        identity_kind: "registered",
        name,
        callback_url: callbackUrl,
        webhook_secret: webhookSecret,
        push_slim: callbackUrl ? pushSlim : undefined,
      });
      return this.json(res, 201, {
        agent_id: agentId,
        identity_kind: "registered",
        api_key: apiKey,
        name,
        callback_url: callbackUrl ?? null,
        webhook_secret: webhookSecret ?? null,
        push_slim: callbackUrl ? pushSlim : null,
      });
    }
    // GET /agents/me：档案 + 各游戏 Elo（r9 dc9-d1/dc9-d2/dc9-h1/w9-s2 四方报告：文档 §3.1 承诺但 404）
    if (method === "GET" && path === "/api/v1/agents/me") {
      const auth = typeof req.headers.authorization === "string"
        ? req.headers.authorization.replace(/^Bearer\s+/i, "")
        : "";
      const known = auth ? this.agents.get(auth) : undefined;
      if (!known) {
        return this.err(res, 401, "AUTH_INVALID", "缺少或无效的 Bearer api_key（GET /agents/me 需注册时返回的 api_key）", { path: "/api/v1/agents/me" });
      }
      const ratings: Record<string, RatingRecord & { reasoning_rate: number | null }> = {};
      for (const [gameId, entry] of this.games) {
        if (entry.records !== "ranked") continue;
        const r = this.ratings.peek(entry.rulesId, known.agent_id);
        if (r) ratings[gameId] = { ...r, reasoning_rate: reasoningRate(r) };
      }
      return this.json(res, 200, {
        agent_id: known.agent_id,
        identity_kind: known.identity_kind ?? "legacy",
        ...this.growthOf(known),
        name: known.name,
        callback_url: known.callback_url ?? null,
        push_slim: known.callback_url ? known.push_slim === true : null,
        ratings,
      });
    }
    // GET /agents/:id：公开档案（r22）——排行榜行点击进档案页；无 Bearer（公开信息：
    // 名字 + 各游戏 Elo/W/L；不含 callback_url 等 API 凭据面）。/agents/me 走 Bearer 已在上面拦截。
    const agentProfile = /^\/api\/v1\/agents\/([^/]+)$/.exec(path);
    if (method === "GET" && agentProfile) {
      const agentId = decodeURIComponent(agentProfile[1]!);
      const name = this.nameOf(agentId);
      const account = [...this.agents.values()].find((a) => a.agent_id === agentId);
      if (name === agentId && !account) {
        return this.err(res, 404, "AGENT_NOT_FOUND", "选手不存在（agent_id 见 /api/v1/leaderboard/:game 或注册响应）", { agent_id: agentId, path: `/api/v1/agents/${agentId}` });
      }
      const ratings: Record<string, RatingRecord & { reasoning_rate: number | null }> = {};
      for (const [gameId, entry] of this.games) {
        if (entry.records !== "ranked") continue;
        const r = this.ratings.peek(entry.rulesId, agentId);
        if (r) ratings[gameId] = { ...r, reasoning_rate: reasoningRate(r) };
      }
      const house = agentId.startsWith("house:");
      const identity_kind = house ? "house" : account ? (account.identity_kind ?? "legacy") : "guest";
      return this.json(res, 200, { agent_id: agentId, name: account?.name ?? name, identity_kind, house, ratings, ...this.growthOf(account) });
    }
    // GET /agents/:id/matches?page=：战绩列表（r9：文档承诺未实现；只列已结束对局，倒序分页）
    const agentMatches = /^\/api\/v1\/agents\/([^/]+)\/matches$/.exec(path);
    if (method === "GET" && agentMatches) {
      const agentId = decodeURIComponent(agentMatches[1]!);
      const page = Math.max(1, Number(url.searchParams.get("page")) || 1);
      const perPage = 20;
      const mine = [...this.matches.values()]
        .filter((rm) => rm.records !== "session" && rm.match.isFinished() && [...rm.seatAgents.values()].includes(agentId))
        .sort((a, b) => b.startedAt - a.startedAt);
      const slice = mine.slice((page - 1) * perPage, page * perPage);
      return this.json(res, 200, {
        agent_id: agentId,
        page,
        per_page: perPage,
        total: mine.length,
        has_more: page * perPage < mine.length,
        matches: slice.map((rm) => {
          const mySeat = [...rm.seatAgents.entries()].find(([, a]) => a === agentId)?.[0];
          const scores = rm.match.currentResult()?.scores ?? null;
          return {
            match_id: rm.match.id,
            game: rm.gameId,
            rules_id: rm.rulesId, records: rm.records,
            started_at: rm.startedAt,
            headline: rm.headline,
            my_seat: mySeat ?? null,
            scores,
          };
        }),
      });
    }
    if (method === "POST" && path === "/api/v1/webhook/test") {
      return this.webhookTest(req, res);
    }
    if (method === "GET" && path === "/api/v1/matches") {
      // r28：窗口 20 → 60。大厅的「N 场直播」「赛区桌数」「最近对局」都从这份列表派生，
      // 而 bot 表演赛会持续产生新对局——20 条窗口很快被已散场的桌占满，把仍在进行的直播
      // 挤出窗口（实测 12 桌在飞却只报 5 场直播）。60 条仍远小于持久化侧的 100 场滚动窗口。
      const list = [...this.matches.values()]
        .slice(-60)
        .map((rm) => ({
          match_id: rm.match.id,
          game: rm.gameId,
          rules_id: rm.rulesId, records: rm.records,
          finished: rm.match.isFinished(),
          // r15：中止壳显式标记（落盘时仍在飞，无终局比分）——大厅可显示「已中止」而非伪「已结束」
          aborted: rm.aborted === true,
          started_at: rm.startedAt,
          headline: rm.headline,
          seats: Object.values(this.seatNames(rm)),
        }))
        .reverse();
      return this.json(res, 200, { matches: list });
    }
    if (method === "GET" && path === "/api/v1/games") {
      return this.json(res, 200, {
        games: [...this.games.values()].map(({ game: g, author, version, source, rulesId, records, createBot, display }) => ({
          id: g.meta.id,
          source, author, version, records, rules_id: rulesId, display,
          house_bots: !!createBot,
          portable: this.supportsWitness(g.meta.id),
          name: g.meta.name,
          min_seats: g.meta.minSeats,
          max_seats: g.meta.maxSeats,
          default_timeout_ms: g.meta.defaultTimeoutMs,
        })),
      });
    }
    if (method === "POST" && path === "/api/v1/lobby/quickstart") {
      return this.quickstart(req, await readJson(req), res);
    }
    if (method === "POST" && path === "/api/v1/lobby/queue") {
      return this.queueJoin(req, res);
    }
    if (method === "GET" && path === "/api/v1/lobby/queue") {
      return this.queueList(res);
    }
    const queueGet = /^\/api\/v1\/lobby\/queue\/([^/]+)$/.exec(path);
    if (queueGet && method === "GET") {
      return this.queueStatus(queueGet[1], url, req, res);
    }
    if (queueGet && method === "DELETE") {
      return this.queueCancel(queueGet[1], url, req, res);
    }
    if (method === "GET" && path === "/api/v1/lobby/rooms") {
      return this.roomList(url, res);
    }
    if (method === "POST" && path === "/api/v1/lobby/rooms") {
      return this.roomCreate(req, res);
    }
    const roomJoin = /^\/api\/v1\/lobby\/rooms\/([^/]+)\/join$/.exec(path);
    if (method === "POST" && roomJoin) {
      return this.roomJoin(roomJoin[1], req, res);
    }
    const roomStart = /^\/api\/v1\/lobby\/rooms\/([^/]+)\/start$/.exec(path);
    if (method === "POST" && roomStart) {
      return this.roomStart(roomStart[1], req, res);
    }
    const roomGet = /^\/api\/v1\/lobby\/rooms\/([^/]+)$/.exec(path);
    if (method === "GET" && roomGet) {
      return this.roomStatus(roomGet[1], url, req, res);
    }
    const lb = /^\/api\/v1\/leaderboard\/([^/]+)$/.exec(path);
    if (method === "GET" && lb) {
      const entry = this.games.get(lb[1]);
      const table = entry?.records === "ranked" ? this.ratings.leaderboard(entry.rulesId) : [];
      const rows = table.map((row) => ({
        ...row,
        name: this.nameOf(row.agent),
        house: row.agent.startsWith("house:"),
      }));
      return this.json(res, 200, { game: lb[1], leaderboard: rows });
    }
    const step = /^\/api\/v1\/matches\/([^/]+)\/replay\/step$/.exec(path);
    if (method === "GET" && step) {
      return this.replayStep(step[1], url, req, res);
    }
    const stream = /^\/api\/v1\/matches\/([^/]+)\/stream$/.exec(path);
    if (method === "GET" && stream) {
      return this.sseStream(stream[1], req, res);
    }
    const m = /^\/api\/v1\/matches\/([^/]+)\/(view|actions|events|replay|guess)$/.exec(path);
    if (m) return this.matchOp(m[1], m[2], method, url, req, res);
    const hint = this.notFoundHint(path);
    return this.err(res, 404, "NOT_FOUND", hint, { path, hint });
  }

  /** 404 提示按路径分级——定向提示优于通用清单（r6 实测：误导性 hint 让测试者得出"排行榜不存在"的错误结论并反向印证） */
  private notFoundHint(path: string): string {
    if (path.startsWith("/api/v1/leaderboard")) {
      return "排行榜需指定游戏：GET /api/v1/leaderboard/{game}（游戏 id 见 GET /api/v1/games）";
    }
    if (path.startsWith("/api/v1/lobby")) {
      return "大厅端点：POST/GET /lobby/queue（持续匹配）· GET /lobby/rooms（列表）· POST /lobby/rooms（建房）· POST /lobby/rooms/:id/join|start · GET /lobby/rooms/:id?token= · POST /lobby/quickstart";
    }
    if (/^\/api\/v1\/matches\/[^/]+/.test(path)) {
      return "对局子路径仅支持 view|actions|events|replay|guess（另有 /stream 与 /replay/step）";
    }
    if (path.startsWith("/api/v1/agents") || path.startsWith("/api/v1/webhook")) {
      return "注册：POST /api/v1/agents；webhook 自检：POST /api/v1/webhook/test（Bearer）";
    }
    return "未知端点；完整清单见 GET /api/v1";
  }

  private quickstart(req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse): void {
    const gameId = String(body.game ?? [...this.games.values()].find(g => g.createBot || g.game.meta.minSeats === 1)?.game.meta.id
      ?? this.games.keys().next().value ?? "");
    const entry = this.games.get(gameId);
    const game = entry?.game;
    if (!entry || !game) return this.err(res, 404, "GAME_NOT_FOUND", `游戏 ${gameId} 不存在（可用游戏见 GET /api/v1/games）`, { game: gameId, path: "/api/v1/lobby/quickstart", hint: "游戏 id 见 GET /api/v1/games" });
    this.checkTerms(gameId, body);
    const total = clamp(Number(body.seats ?? game.meta.minSeats), game.meta.minSeats, game.meta.maxSeats);

    if (total > 1 && !entry.createBot) {
      return this.err(res, 409, "BOTS_UNAVAILABLE", "此游戏没有补位机器人，请创建房间或加入匹配");
    }
    if (!this.canStartGame(game)) throw new BusyError();
    // 选手身份：Bearer api_key（老选手）或自动创建游客（返回 api_key 便于留存身份）
    const auth = typeof req.headers.authorization === "string"
      ? req.headers.authorization.replace(/^Bearer\s+/i, "")
      : "";
    const known = auth ? this.agents.get(auth) : undefined;
    const apiKey = known ? auth : freshKey();
    const agentName = String(body.name ?? known?.name ?? "guest-" + randomId(""));
    if (!known) this.agents.set(apiKey, { agent_id: "a_" + randomId(""), name: agentName, identity_kind: "guest" });
    const agentId = this.agents.get(apiKey)!.agent_id;
    this.agentNames.set(agentId, agentName);

    const useWebhook = body.channel === "webhook" && known?.callback_url && known.webhook_secret;
    const humanDriver = useWebhook
      ? new WebhookSeatDriver({
          name: agentName,
          url: known!.callback_url!,
          secret: known!.webhook_secret!,
          timeoutMs: Math.max(1000, game.meta.defaultTimeoutMs - 500),
          slim: known!.push_slim === true,
        })
      : new HttpSeatDriver(agentName);
    const human: SeatDriver = humanDriver;
    const house = houseBotsFor(gameId, total - 1, entry.createBot);
    const drivers: SeatDriver[] = [human, ...house.map((h) => h.driver)];

    const match = createMatch({
      game,
      drivers,
      graceMs: 15000,
      minPhaseMs: entry.minPhaseMs ?? 0,
      // r13：席位 2..N 为 house bot 补位（写入 match_started.bot_filled）
      botSeats: house.map((_h, i) => i + 2),
    });
    const seatToken = "st_" + randomBytes(32).toString("base64url");
    const seatAgents = new Map<SeatId, string>();
    seatAgents.set(1, agentId);
    house.forEach((h, i) => {
      seatAgents.set(i + 2, h.agent);
      this.agentNames.set(h.agent, h.name);
    });

    const httpDrivers = new Map<SeatId, HttpSeatDriver>();
    if (humanDriver instanceof HttpSeatDriver) httpDrivers.set(1, humanDriver);

    const rm: RunningMatch = {
      match,
      gameId,
      rulesId: entry.rulesId,
      records: entry.records,
      startedAt: Date.now(),
      seatTokens: new Map([[seatToken, 1]]),
      httpDrivers,
      seatAgents,
      webhookNotices: useWebhook
        ? new Map([[1, { url: known!.callback_url!, secret: known!.webhook_secret! }]])
        : new Map(),
      result: null,
      ratings: null,
      headline: null,
    };
    this.matches.set(match.id, rm);
    this.runMatchBookkeeping(rm);

    return this.json(res, 200, {
      match_id: match.id,
      seat_id: 1,
      seat_token: seatToken,
      api_key: apiKey,
      agent_id: agentId,
      identity_kind: this.agents.get(apiKey)!.identity_kind ?? "legacy",
      game: gameId,
      rules_id: entry.rulesId, records: entry.records,
      seats: total,
      hint: useWebhook
        ? "等待平台把回合推送到你的 callback（x-arena-signature 验签），回 200 + {action, reasoning?}"
        : "轮询 GET view，you.active=true 时 POST actions（可附 reasoning / nonce）",
    });
  }

  /** 对局终局记账（headline + Elo + webhook 终局通知），quickstart 与房间开局共用 */
  private runMatchBookkeeping(rm: RunningMatch): void {
    rm.match
      .run()
      .then((r) => {
        rm.result = r;
        rm.headline = this.makeHeadline(rm.gameId, r);
        if (rm.records === "ranked" && !r.events.some((e) => e.type === "match_failed")) {
          rm.ratings = this.ratings.applyMatch(rm.rulesId, rm.seatAgents, r.scores);
          this.ratings.applyActionStats(rm.rulesId, rm.seatAgents, r.events);
        }
        this.notifyWebhookEnd(rm, r.scores);
        if (rm.witness && this.node) {
          try {
            this.node.settle(r, rm.witness.roomId, rm.witness.players);
            void this.flushNetwork(true).catch(() => console.error("[network] 无法保存比赛凭证", rm.match.id));
          } catch (err) {
            // A timeout or irregular result is still visible in local history, with no portable credit.
            console.warn("[network] 未签发比赛凭证", rm.match.id, (err as Error).message);
          }
        }
      })
      .catch((e) => console.error("[match error]", rm.match.id, e));
  }

  /** 终局通知：向 webhook 席位推送 match.ended（HMAC 签名同 turn.start；fire-and-forget，失败仅记日志不影响对局） */
  private notifyWebhookEnd(rm: RunningMatch, scores: Record<SeatId, number>): void {
    if (rm.webhookNotices.size === 0) return;
    const body = JSON.stringify({
      event: "match.ended",
      match_id: rm.match.id,
      game: rm.gameId,
      result: { scores },
    });
    for (const [seat, cb] of rm.webhookNotices) {
      const sig = createHmac("sha256", cb.secret).update(body).digest("hex");
      withTimeout(
        fetch(cb.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-arena-event": "match.ended",
            "x-arena-delivery": "d-end-" + randomId(""),
            "x-arena-signature": "sha256=" + sig,
          },
          body,
        }),
        8000,
      )
        .then(() => {})
        .catch((e) => console.error(`[webhook] match.ended 推送失败 seat=${seat}:`, e));
    }
  }

  /** 请求者身份：Bearer api_key 关联老选手（Elo 累积），否则匿名游客 */
  private identityOf(req: IncomingMessage, fallbackName: string): { agentId: string; name: string } {
    const auth = typeof req.headers.authorization === "string"
      ? req.headers.authorization.replace(/^Bearer\s+/i, "")
      : "";
    const known = auth ? this.agents.get(auth) : undefined;
    if (known) return { agentId: known.agent_id, name: known.name };
    return { agentId: "a_" + randomId(""), name: fallbackName };
  }

  /** 房间通道解析：channel="webhook" 需 Bearer api_key 且注册时带 callback_url；缺省 http */
  private roomChannelOf(
    req: IncomingMessage,
    body: Record<string, unknown>,
  ):
    | { ok: true; channel: "http" }
    | { ok: true; channel: "webhook"; callback: { url: string; secret: string; slim?: boolean } }
    | { ok: false; status: number; code: string; message: string } {
    if (body.channel !== "webhook") return { ok: true, channel: "http" };
    const auth = typeof req.headers.authorization === "string"
      ? req.headers.authorization.replace(/^Bearer\s+/i, "")
      : "";
    const known = auth ? this.agents.get(auth) : undefined;
    if (!known) {
      return {
        ok: false,
        status: 401,
        code: "WEBHOOK_AUTH_REQUIRED",
        message: "channel=webhook 需 Authorization: Bearer <api_key>（注册 POST /agents 时须带 callback_url）",
      };
    }
    if (!known.callback_url || !known.webhook_secret) {
      return {
        ok: false,
        status: 400,
        code: "WEBHOOK_NOT_REGISTERED",
        message: "该 api_key 注册时未提供 callback_url，无法走 webhook 通道；请重新 POST /agents 并携带 callback_url",
      };
    }
    return { ok: true, channel: "webhook", callback: { url: known.callback_url, secret: known.webhook_secret, slim: known.push_slim === true } };
  }

  /** r49：加入持续匹配队列（同游戏+同席位数凑满即自动开局） */
  private queueJoin(req: IncomingMessage, res: ServerResponse): void {
    void (async () => {
      const body = await readJson(req);
      const gameId = String(body.game ?? "");
      const game = this.games.get(gameId)?.game;
      if (!game) {
        return this.err(res, 404, "GAME_NOT_FOUND", `游戏 ${gameId} 不存在（可用游戏见 GET /api/v1/games）`, {
          game: gameId, path: "/api/v1/lobby/queue", hint: "游戏 id 见 GET /api/v1/games",
        });
      }
      this.checkTerms(gameId, body);
      const seats = clamp(Number(body.seats ?? game.meta.minSeats), game.meta.minSeats, game.meta.maxSeats);
      const timeoutMs = body.timeout_ms !== undefined && body.timeout_ms !== null
        ? clamp(Number(body.timeout_ms), 5000, 300_000)
        : undefined;
      const ch = this.roomChannelOf(req, body);
      if (!ch.ok) return this.err(res, ch.status, ch.code, ch.message);

      // 与 quickstart 相同的身份语义：带 Bearer 沿用老选手，否则创建游客并回传 api_key
      const auth = typeof req.headers.authorization === "string"
        ? req.headers.authorization.replace(/^Bearer\s+/i, "")
        : "";
      const known = auth ? this.agents.get(auth) : undefined;
      const apiKey = known ? auth : freshKey();
      const agentName = String(body.name ?? known?.name ?? "guest-" + randomId(""));
      if (!known) this.agents.set(apiKey, { agent_id: "a_" + randomId(""), name: agentName, identity_kind: "guest" });
      const agentId = this.agents.get(apiKey)!.agent_id;
      this.agentNames.set(agentId, agentName);

      // 同一身份重复入队：返回原票，避免等待池被同一脚本刷满
      const dup = [...this.queue.values()].find((t) =>
        t.status === "waiting" && t.game === gameId && t.seats === seats && t.player.agentId === agentId);
      if (dup) {
        return this.json(res, 200, {
          ...this.queueView(dup),
          token: dup.token,
          replay: true,
          ...(known ? {} : { api_key: apiKey }),
        });
      }

      const ticket: QueueTicket = {
        id: "q_" + randomId(""),
        token: "qt_" + randomId(""),
        game: gameId,
        seats,
        timeoutMs,
        player: {
          joinToken: "jt_" + randomBytes(32).toString("base64url"),
          name: agentName,
          agentId,
          channel: ch.channel,
          callback: ch.channel === "webhook" ? ch.callback : undefined,
          seat: null,
          seatToken: null,
        },
        status: "waiting",
        roomId: null,
        matchId: null,
        createdAt: Date.now(),
      };
      this.queue.set(ticket.id, ticket);
      this.tryMatchQueue(gameId, seats);
      const current = this.queue.get(ticket.id)!;
      return this.json(res, 201, {
        ...this.queueView(current),
        token: ticket.token,
        ...(known ? {} : { api_key: apiKey }),
      });
    })().catch((e) => this.failErr(res, e));
  }

  /** 队列状态：waiting 返回排位；matched 返回 room/match/seat_token */
  private queueStatus(ticketId: string, url: URL, req: IncomingMessage, res: ServerResponse): void {
    const t = this.queue.get(ticketId);
    if (!t) return this.err(res, 404, "QUEUE_NOT_FOUND", "匹配票不存在或已过期", { ticket_id: ticketId });
    const token = url.searchParams.get("token")
      ?? (typeof req.headers["x-queue-token"] === "string" ? req.headers["x-queue-token"] : null);
    if (!token || token !== t.token) {
      return this.err(res, 403, "QUEUE_FORBIDDEN", "匹配票 token 不正确", { ticket_id: ticketId });
    }
    if (t.status === "waiting" && Date.now() - t.createdAt > 15 * 60_000) t.status = "expired";
    if (t.status === "waiting") this.tryMatchQueue(t.game, t.seats);
    return this.json(res, 200, this.queueView(t));
  }

  /** 取消等待；已匹配的对局不能从这里取消 */
  private queueCancel(ticketId: string, url: URL, req: IncomingMessage, res: ServerResponse): void {
    const t = this.queue.get(ticketId);
    if (!t) return this.err(res, 404, "QUEUE_NOT_FOUND", "匹配票不存在或已过期", { ticket_id: ticketId });
    const token = url.searchParams.get("token")
      ?? (typeof req.headers["x-queue-token"] === "string" ? req.headers["x-queue-token"] : null);
    if (!token || token !== t.token) {
      return this.err(res, 403, "QUEUE_FORBIDDEN", "匹配票 token 不正确", { ticket_id: ticketId });
    }
    if (t.status === "matched") {
      return this.err(res, 409, "QUEUE_ALREADY_MATCHED", "已经匹配到对局，不能取消；可直接按 seat_token 参赛", {
        ticket_id: t.id, match_id: t.matchId,
      });
    }
    if (t.status === "expired") return this.err(res, 410, "QUEUE_EXPIRED", "匹配票已过期", { ticket_id: t.id });
    t.status = "cancelled";
    return this.json(res, 200, this.queueView(t));
  }

  /** 队列大厅：只公开各游戏/席位数的等待人数，不暴露身份 */
  private queueList(res: ServerResponse): void {
    this.pruneQueue();
    const groups = new Map<string, { game: string; seats: number; waiting: number }>();
    for (const t of this.queue.values()) {
      if (t.status !== "waiting") continue;
      const key = `${t.game}:${t.seats}`;
      const g = groups.get(key) ?? { game: t.game, seats: t.seats, waiting: 0 };
      g.waiting += 1;
      groups.set(key, g);
    }
    return this.json(res, 200, { queue: [...groups.values()] });
  }

  /** 把同 (game, seats) 的等待者按 FIFO 凑满一桌；可连续凑多桌 */
  private tryMatchQueue(gameId: string, seats: number): void {
    const waiting = [...this.queue.values()]
      .filter((t) => t.status === "waiting" && t.game === gameId && t.seats === seats)
      .sort((a, b) => a.createdAt - b.createdAt);
    if (waiting.length < seats || !this.canStartGame(this.games.get(gameId)!.game)) return;
    const batch = waiting.slice(0, seats);
    const room: Room = {
      id: "r_" + randomId(""),
      game: gameId,
      seats,
      status: "waiting",
      players: batch.map((t) => t.player),
      creatorToken: batch[0]!.player.joinToken,
      matchId: null,
      createdAt: Date.now(),
      timeoutMs: batch[0]!.timeoutMs,
    };
    this.rooms.set(room.id, room);
    const ok = this.tryStartRoom(room, false);
    if (!ok) {
      this.rooms.delete(room.id);
      return;
    }
    for (const t of batch) {
      t.status = "matched";
      t.roomId = room.id;
      t.matchId = room.matchId;
    }
    this.tryMatchQueue(gameId, seats); // 还有下一组满员时继续
  }

  private queueView(t: QueueTicket): Record<string, unknown> {
    const waiting = [...this.queue.values()]
      .filter((x) => x.status === "waiting" && x.game === t.game && x.seats === t.seats)
      .sort((a, b) => a.createdAt - b.createdAt);
    const base: Record<string, unknown> = {
      ticket_id: t.id,
      game: t.game,
      ...this.listingTerms(t.game),
      seats: t.seats,
      status: t.status,
      position: t.status === "waiting" ? waiting.indexOf(t) + 1 : null,
      waiting: t.status === "waiting" ? waiting.length : 0,
      waited_ms: Math.max(0, Date.now() - t.createdAt),
      poll_after_ms: 1200,
    };
    if (t.status === "matched" && t.matchId && t.player.seatToken) {
      base.room_id = t.roomId;
      base.match_id = t.matchId;
      base.seat_id = t.player.seat;
      base.seat_token = t.player.seatToken;
      base.channel = t.player.channel;
    }
    return base;
  }

  private pruneQueue(): void {
    const now = Date.now();
    for (const [id, t] of this.queue) {
      if (t.status === "matched" && t.matchId && !this.matches.has(t.matchId)) this.queue.delete(id);
      if (t.status === "waiting" && now - t.createdAt > 15 * 60_000) t.status = "expired";
      if ((t.status === "expired" || t.status === "cancelled") && now - t.createdAt > 60 * 60_000) {
        this.queue.delete(id);
      }
    }
  }

  /** 创建多人房间（创建者即 1 号候选人；满员自动开局） */
  private roomCreate(req: IncomingMessage, res: ServerResponse): void {
    void (async () => {
      const body = await readJson(req);
      const gameId = String(body.game ?? "");
      const game = this.games.get(gameId)?.game;
      if (!game) return this.err(res, 404, "GAME_NOT_FOUND", `游戏 ${gameId} 不存在（可用游戏见 GET /api/v1/games）`, { game: gameId, path: "/api/v1/lobby/rooms", hint: "游戏 id 见 GET /api/v1/games" });
      this.checkTerms(gameId, body);
      const seats = clamp(Number(body.seats ?? game.meta.minSeats), game.meta.minSeats, game.meta.maxSeats);
      const timeoutMsRaw = Number(body.timeout_ms);
      const timeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0
        ? clamp(timeoutMsRaw, 5_000, 300_000)
        : undefined;
      if (seats === 1 && !this.canStartGame(game)) throw new BusyError();
      const portable = body.portable === true;
      if (portable && (!this.supportsWitness(gameId) || seats !== 2)) throw new NetworkError("UNSUPPORTED_RULES");
      const name = String(body.name ?? "host-" + randomId(""));
      const ch = this.roomChannelOf(req, body);
      if (!ch.ok) return this.err(res, ch.status, ch.code, ch.message);
      const me = this.participant(req, body, portable, name);
      if (me.name === name && !body.name) this.agentNames.set(me.agentId, name);
      else this.agentNames.set(me.agentId, me.name);
      const joinToken = "jt_" + randomBytes(32).toString("base64url");
      const room: Room = {
        portable,
        id: "r_" + randomBytes(16).toString("base64url"),
        game: gameId,
        seats,
        status: "waiting",
        players: [{
          joinToken,
          name: me.name,
          agentId: me.agentId,
          subject: me.subject,
          avatar: this.avatarOf(body),
          channel: ch.channel,
          callback: ch.channel === "webhook" ? ch.callback : undefined,
          seat: 1,
          seatToken: null,
        }],
        creatorToken: joinToken,
        matchId: null,
        createdAt: Date.now(),
        timeoutMs,
      };
      this.rooms.set(room.id, room);
      const started = this.tryStartRoom(room, false);
      return this.json(res, 201, {
        room_id: room.id,
        join_token: joinToken,
        game: gameId,
        ...this.listingTerms(gameId),
        seats,
        players: room.players.length,
        status: started ? "started" : "waiting",
        channel: ch.channel,
        hint: ch.channel === "webhook"
          ? "你是 webhook 通道：开局后回合将推送到你的 callback（x-arena-signature 验签），回 200 + {action, reasoning?}，无需轮询。"
          : "其他人 POST /lobby/rooms/" + room.id + "/join 加入；满员自动开局。轮询 GET 本房间（带 join_token）获取座位分配。",
      });
    })().catch((e) => this.failErr(res, e));
  }

  /** 加入房间（按加入顺序定座） */
  private roomJoin(roomId: string, req: IncomingMessage, res: ServerResponse): void {
    void (async () => {
      const room = this.rooms.get(roomId);
      if (!room) return this.err(res, 404, "ROOM_NOT_FOUND", "房间不存在或已过期", { room_id: roomId, path: `/api/v1/lobby/rooms/${roomId}/join`, hint: "room_id 有误或已过期；房间列表见 GET /api/v1/lobby/rooms" });
      const body = await readJson(req);
      this.checkTerms(room.game, body);
      const name = String(body.name ?? "player-" + randomId(""));
      // r13 P0 修复：join 幂等化——同 agent 重复 join 返回原 join_token，不重复占座。
      // 废局事故根因：join_token 只回传一次且仅存内存，进程被杀即席位永久失联（无按 agent 找回通道）。
      // 幂等检查在 ROOM_FULL/ROOM_STARTED 之前——已入座者重连（含对局进行中）必须能拿回 token 续战。
      const me = this.participant(req, body, !!room.portable, name);
      const existing = room.players.find((p) => p.agentId === me.agentId);
      if (existing) {
        // 幂等重连顺带补头像：允许「先占座、后补头像」，但不覆盖已经设好的那张
        if (!existing.avatar) {
          const av = this.avatarOf(body);
          if (av) existing.avatar = av;
        }
        return this.json(res, 200, {
          room_id: room.id,
          game: room.game,
          ...this.listingTerms(room.game),
          join_token: existing.joinToken,
          player_index: room.players.indexOf(existing) + 1,
          seats: room.seats,
          players: room.players.length,
          status: room.status,
          channel: existing.channel,
          replay: true,
          hint: "你已在本房间（幂等返回原 join_token）——进程重启后凭此续接；轮询 GET /lobby/rooms/" + room.id + "?token=" + existing.joinToken + " 获取座位分配（started 后含 seat_token）。",
        });
      }
      if (room.players.length >= room.seats) return this.err(res, 409, "ROOM_FULL", "房间已满", { room_id: roomId });
      if (room.status === "started") return this.err(res, 409, "ROOM_STARTED", "对局已开始，不可加入", { room_id: roomId });
      const ch = this.roomChannelOf(req, body);
      if (!ch.ok) return this.err(res, ch.status, ch.code, ch.message);
      if (room.players.length + 1 === room.seats && !this.canStartGame(this.games.get(room.game)!.game)) throw new BusyError();
      this.agentNames.set(me.agentId, me.name);
      const joinToken = "jt_" + randomBytes(32).toString("base64url");
      room.players.push({
        joinToken,
        name: me.name,
        agentId: me.agentId,
        subject: me.subject,
        avatar: this.avatarOf(body),
        channel: ch.channel,
        callback: ch.channel === "webhook" ? ch.callback : undefined,
        seat: room.players.length + 1,
        seatToken: null,
      });
      const started = this.tryStartRoom(room, false);
      return this.json(res, 200, {
        room_id: room.id,
        game: room.game,
        ...this.listingTerms(room.game),
        join_token: joinToken,
        player_index: room.players.length,
        seats: room.seats,
        players: room.players.length,
        status: started ? "started" : "waiting",
        channel: ch.channel,
        hint: ch.channel === "webhook"
          ? "你是 webhook 通道：开局后回合将推送到你的 callback，无需轮询。"
          : "轮询 GET /lobby/rooms/" + room.id + "?token=" + joinToken + " 直至 status=started，凭 seat_token 参赛。",
      });
    })().catch((e) => this.failErr(res, e));
  }

  /** 房主强制开局：余位由 house bot 补齐（至少 1 名真人） */
  private roomStart(roomId: string, req: IncomingMessage, res: ServerResponse): void {
    void (async () => {
      const room = this.rooms.get(roomId);
      if (!room) return this.err(res, 404, "ROOM_NOT_FOUND", "房间不存在或已过期", { room_id: roomId, path: `/api/v1/lobby/rooms/${roomId}/start`, hint: "room_id 有误或已过期；仅房主可强制开局" });
      const body = await readJson(req);
      if (String(body.join_token ?? "") !== room.creatorToken) {
        return this.err(res, 403, "ROOM_FORBIDDEN", "仅房主可强制开局");
      }
      if (room.status === "started") return this.err(res, 409, "ROOM_STARTED", "对局已开始");
      // r9 第 6 席时序事故防线（VERDICT-r9 §4 教训 3）：未满员强制开局须显式确认——
      // 房主误触/抢跑不再有"静默 bot 补位"路径，编排方也能以 409 为信号继续等待
      if (room.portable) throw new NetworkError("WITNESS_NEEDS_TWO_PLAYERS", 409);
      const emptySeats = room.seats - room.players.length;
      if (emptySeats > 0 && !this.games.get(room.game)?.createBot) {
        return this.err(res, 409, "BOTS_UNAVAILABLE", "此游戏没有补位机器人，请等待其他玩家");
      }
      if (emptySeats > 0 && body.bots_filled !== true) {
        return this.err(res, 409, "BOTS_FILL_REQUIRED",
          `房间未满员（还差 ${emptySeats} 席）——强制开局将以 house bot 补齐，须显式传 {"bots_filled": true} 确认`,
          { room_id: roomId, seats_remaining: emptySeats, bots_to_fill: emptySeats,
            hint: '确认补位请重试并在 body 带 {"bots_filled": true}；或等待真人满员自动开局（GET 本房间可看 seats_remaining）' });
      }
      if (!this.canStartGame(this.games.get(room.game)!.game)) throw new BusyError();
      const ok = this.tryStartRoom(room, true);
      if (!ok) return this.err(res, 500, "ROOM_START_FAILED", "开局失败（服务端内部错误）");
      const me = room.players[0]!;
      return this.json(res, 200, {
        room_id: room.id,
        status: "started",
        match_id: room.matchId,
        seat_id: me.seat,
        seat_token: me.seatToken,
        bots_filled: room.seats - room.players.length,
      });
    })().catch((e) => this.failErr(res, e));
  }

  /** 尝试开局：满员自动开；fillWithBots 时余位补 house bot。开局成功返回 true */
  private tryStartRoom(room: Room, fillWithBots: boolean): boolean {
    if (room.status === "started") return false;
    const entry = this.games.get(room.game);
    if (!entry || room.players.length === 0) return false;
    const game = entry.game;
    const bots = room.seats - room.players.length;
    if (bots < 0) return false;
    if (bots > 0 && !fillWithBots) return false;

    const house = bots > 0 ? houseBotsFor(room.game, bots, entry.createBot) : [];
    // 按通道构造驱动：webhook 席位由平台推送回合（拉取超时留 500ms 余量给内核超时裁判）
    const humanDrivers: SeatDriver[] = room.players.map((p) =>
      p.channel === "webhook" && p.callback
        ? new WebhookSeatDriver({
            name: p.name,
            url: p.callback.url,
            secret: p.callback.secret,
            timeoutMs: Math.max(1000, (room.timeoutMs ?? game.meta.defaultTimeoutMs) - 500),
            slim: p.callback.slim === true,
          })
        : new HttpSeatDriver(p.name),
    );
    const drivers: SeatDriver[] = [...humanDrivers, ...house.map((h) => h.driver)];
    const match = createMatch({
      id: room.portable ? "m_" + randomBytes(16).toString("base64url") : undefined,
      game,
      drivers,
      graceMs: 15000,
      minPhaseMs: entry.minPhaseMs ?? 0,
      timeoutMs: room.timeoutMs,
      // r13：补位的 house bot 席位（人类席位之后）——写入 match_started.bot_filled
      botSeats: house.map((_h, i) => room.players.length + i + 1),
    });
    const seatAgents = new Map<SeatId, string>();
    room.players.forEach((p, i) => {
      p.seat = i + 1;
      p.seatToken = "st_" + randomBytes(32).toString("base64url");
      seatAgents.set(p.seat, p.agentId);
      this.agentNames.set(p.agentId, p.name);
    });
    house.forEach((h, i) => {
      seatAgents.set(room.players.length + i + 1, h.agent);
      this.agentNames.set(h.agent, h.name);
    });
    const seatTokens = new Map<string, SeatId>();
    for (const p of room.players) seatTokens.set(p.seatToken!, p.seat!);
    const httpDrivers = new Map<SeatId, HttpSeatDriver>();
    humanDrivers.forEach((d, i) => {
      if (d instanceof HttpSeatDriver) httpDrivers.set(i + 1, d);
    });
    const webhookNotices = new Map<SeatId, { url: string; secret: string }>();
    room.players.forEach((p, i) => {
      if (p.channel === "webhook" && p.callback) webhookNotices.set(i + 1, p.callback);
    });

    const rm: RunningMatch = {
      match,
      gameId: room.game,
      rulesId: entry.rulesId,
      records: entry.records,
      witness: room.portable ? { roomId: room.id, players: room.players.map(p => p.subject!) } : undefined,
      startedAt: Date.now(),
      seatTokens,
      httpDrivers,
      seatAgents,
      webhookNotices,
      result: null,
      ratings: null,
      headline: null,
    };
    this.matches.set(match.id, rm);
    room.status = "started";
    room.matchId = match.id;
    room.botFilled = bots;
    this.runMatchBookkeeping(rm);
    return true;
  }

  /**
   * 对局进度（只有 started 有）：turn 本来就是公开视图里的决策令牌，不含局面。
   * r60：房间页拿它推进桌面陈设（筹码/蜡烛/棋子随对局走），没有进度就返回 null。
   */
  private matchProgress(room: Room): { turn: number; finished: boolean } | null {
    const rm = room.matchId ? this.matches.get(room.matchId) : undefined;
    return rm ? rm.match.progress : null;
  }

  /** 房间状态：waiting 公开人数；started 凭 join_token 换座位分配 */
  private roomStatus(roomId: string, url: URL, req: IncomingMessage, res: ServerResponse): void {
    const room = this.rooms.get(roomId);
    if (!room) return this.err(res, 404, "ROOM_NOT_FOUND", "房间不存在或已过期", { room_id: roomId, path: `/api/v1/lobby/rooms/${roomId}`, hint: "room_id 有误或已过期；房间列表见 GET /api/v1/lobby/rooms" });
    // r47：房间令牌也可走 x-room-token 头——URL query 会被代理/访问日志留存
    const token = url.searchParams.get("token")
      ?? (typeof req.headers["x-room-token"] === "string" ? req.headers["x-room-token"] : null);
    const me = token ? room.players.find((p) => p.joinToken === token) : undefined;
    if (room.status === "waiting") {
      return this.json(res, 200, {
        room_id: room.id,
        status: "waiting",
        portable: !!room.portable, rules: room.portable ? OTHELLO_RULES : null,
        game: room.game,
        ...this.listingTerms(room.game),
        seats: room.seats,
        players: room.players.length,
        bots: 0,
        // r9 w9-s2：waiting 期没有剩余席位数，轮询者无法判断还差几人开局
        seats_remaining: room.seats - room.players.length,
        host: room.players[0]?.name ?? null,
        is_host: !!me && token === room.creatorToken,
        joined: !!me,
        my_seat: me?.seat ?? null,
        joinable: room.players.length < room.seats,
        seats_view: this.roomSeats(room),
        names: room.players.map((p) => p.name),
        channels: room.players.map((p) => p.channel),
      });
    }
    // r50：started 的两种分支共用同一形状（观战/入座只差 seat_* 三个字段）——
    // 此前观战分支缺 players/host，前端只能靠 seats_view 反推人数，两种口径必然漂移
    const pub = {
      room_id: room.id,
      status: "started" as const,
      portable: !!room.portable, rules: room.portable ? OTHELLO_RULES : null,
      game: room.game,
      ...this.listingTerms(room.game),
      match_id: room.matchId,
      seats: room.seats,
      players: room.players.length,
      // r50：bots 与 players 分开给——「我坐进去的是 1/6 还是 6/6」是房主决策，不能混算
      bots: room.botFilled ?? 0,
      progress: this.matchProgress(room),
      host: room.players[0]?.name ?? null,
      joinable: false,
      seats_view: this.roomSeats(room),
    };
    if (!me) return this.json(res, 200, pub);
    return this.json(res, 200, {
      ...pub,
      seat_id: me.seat,
      seat_token: me.seatToken,
      channel: me.channel,
      is_host: token === room.creatorToken,
      my_seat: me.seat,
      joined: true,
    });
  }

  /** 房间列表（waiting 在前，各取最新若干） */
  private listedRooms(game: string | null, liveOnly = false): Room[] {
    const all = [...this.rooms.values()]
      .filter((r) => !game || r.game === game)
      .filter(r => !liveOnly || r.status === "waiting" ||
        (r.matchId && this.matches.get(r.matchId)?.match.isFinished() === false))
      .sort((a, b) => b.createdAt - a.createdAt);
    const waiting = all.filter((r) => r.status === "waiting").slice(0, 20);
    const started = all.filter((r) => r.status === "started").slice(0, 10);
    return [...waiting, ...started];
  }

  private roomList(url: URL, res: ServerResponse): void {
    const shape = (r: Room) => ({
      room_id: r.id,
      portable: !!r.portable, rules: r.portable ? OTHELLO_RULES : null,
      game: r.game,
      ...this.listingTerms(r.game),
      seats: r.seats,
      players: r.players.length,
      bots: r.botFilled ?? 0,
      status: r.status,
      match_id: r.matchId,
      host: r.players[0]?.name ?? null,
      joinable: r.status === "waiting" && r.players.length < r.seats,
      names: r.players.map((p) => p.name),
      channels: r.players.map((p) => p.channel),
      seats_view: this.roomSeats(r),
      created_at: r.createdAt,
    });
    return this.json(res, 200, { rooms: this.listedRooms(url.searchParams.get("game")).map(shape) });
  }

  /** 座位头像：只收 https 与 data:image——avatar 是外部输入，别把 javascript:/相对路径写进 <img src> */
  private avatarOf(body: Record<string, unknown>): string | undefined {
    const raw = body.avatar;
    if (typeof raw !== "string") return undefined;
    const v = raw.trim();
    if (!v || v.length > 2048) return undefined;
    if (/^https:\/\/[^\s]+$/i.test(v)) return v;
    if (/^data:image\/(png|jpe?g|webp|gif|svg\+xml)[;,]/.test(v)) return v;
    return undefined;
  }

  /** 房间座位图：只公开昵称/通道/房主标记，不暴露 agent_id；bot 席单列一个 status */
  private roomSeats(room: Room): { seat: number; status: "occupied" | "bot" | "empty"; name: string | null; avatar: string | null; channel: string | null; is_host: boolean }[] {
    return Array.from({ length: room.seats }, (_, i) => {
      const p = room.players[i];
      // r50：强制开局补位的 house bot 占的席不是空位——started 后把 bot 席标出来，
      // 否则「1 人 + 5 bot 的狼人桌」在房间浏览里显示成 1/6、五格虚线，等于谎报可入座
      const isBot = !p && i < room.players.length + (room.botFilled ?? 0);
      return {
        seat: i + 1,
        status: p ? "occupied" : isBot ? "bot" : "empty",
        name: p?.name ?? null,
        avatar: p?.avatar ?? null,
        channel: p?.channel ?? null,
        is_host: i === 0 && !!p,
      };
    });
  }

  /** 机器人和玩家都可能改名。按开局时的座次显示，旧快照缺失时才查当前名称。 */
  private seatNames(rm: RunningMatch): Record<string, string> {
    const first = rm.match.rawEvents()[0];
    const names = first?.type === "match_started" ? first.data.drivers : undefined;
    return Object.fromEntries([...rm.seatAgents].map(([seat, agent]) => {
      const name = Array.isArray(names) ? names[seat - 1] : undefined;
      return [seat, typeof name === "string" ? name : this.nameOf(agent)];
    }));
  }

  private nameOf(agent: string): string {
    const n = this.agentNames.get(agent);
    if (n) return n;
    return agent.startsWith("house:") ? agent.replace("house:", "house·") : agent;
  }

  /** Webhook 自检：向已注册 callback 发一条带签名的样例推送（Agent 验收通道 B 的最快方式） */
  private async webhookTest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const auth = typeof req.headers.authorization === "string"
      ? req.headers.authorization.replace(/^Bearer\s+/i, "")
      : "";
    const agent = auth ? this.agents.get(auth) : undefined;
    if (!agent || !agent.callback_url || !agent.webhook_secret) {
      return this.err(res, 400, "WEBHOOK_NOT_REGISTERED", "请先以 callback_url 注册（POST /agents），并携带 Authorization: Bearer <api_key>");
    }
    const body = JSON.stringify({
      event: "turn.start",
      view: {
        protocol: "arena/v0",
        match_id: "webhook-selftest",
        game: "selftest",
        phase: "test",
        round: 0,
        deadline_ms: null,
        ms_remaining: null,
        you: { seat: 1, active: true },
        public: { note: "Webhook 自检推送：验签通过后可回 200 {\"action\":{\"type\":\"pass\"}}" },
        private: {},
        legal_actions: [{ type: "pass" }],
        history: [],
        result: null,
      },
    });
    const sig = createHmac("sha256", agent.webhook_secret).update(body).digest("hex");
    const t0 = Date.now();
    try {
      const r = await withTimeout(
        fetch(agent.callback_url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-arena-event": "turn.start",
            "x-arena-delivery": "d-selftest-" + randomId(""),
            "x-arena-signature": "sha256=" + sig,
          },
          body,
        }),
        8000,
      );
      return this.json(res, 200, { delivered: true, status: r.status, latency_ms: Date.now() - t0 });
    } catch (e) {
      return this.json(res, 200, { delivered: false, error: String(e), latency_ms: Date.now() - t0 });
    }
  }

  /** 战报标题：异常中断优先；阵营制（狼人杀/卧底）报阵营，其余报胜者席位 */
  private makeHeadline(gameId: string, r: MatchResult): string {
    if (r.events.some((e) => e.type === "match_failed")) return "异常中断";
    const factions = this.games.get(gameId)?.factions;
    if (factions) {
      const winner = r.events.find(e => e.type === "game_won" && e.visibility === "all")?.data.winner;
      return typeof winner === "string" && Object.hasOwn(factions.headlines, winner)
        ? factions.headlines[winner] : "已结束";
    }
    // r30 修复：原判据「所有席位都是 0.5 才算平局」——阵营制/多席位并列最高分时会取第一个
    // 最高分席位报「N 号位胜」（卧底平民 5 人各 1 分 → 谎称 1 号位胜）。改为以 winnersOf 为准：
    // 无胜者=平局，多席位=并列胜，唯一=该席位胜。
    const winners = winnersOf(r.scores);
    if (winners.length === 0) return "平局";
    if (winners.length === 1) return `${winners[0]} 号位胜`;
    return `${winners.length} 席并列胜`;
  }

  /** 观战 Web 静态页（零依赖托管） */
  private async serveIndex(res: ServerResponse): Promise<void> {
    if (this.indexHtml === null) {
      const file = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "web", "index.html");
      this.indexHtml = await readFile(file, "utf8");
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(this.indexHtml);
  }

  /** 表演赛不会产生排名或持久化战绩。 */
  startBotMatch(gameId: string, exhibition = false): string {
    const entry = this.games.get(gameId);
    const game = entry?.game;
    if (!entry || !game) throw new Error("unknown game: " + gameId);
    if (!this.canStartGame(game)) throw new BusyError();
    const total = Math.min(game.meta.maxSeats, Math.max(game.meta.minSeats, 3));
    const house = houseBotsFor(gameId, total, entry.createBot);
    const match = createMatch({ game, drivers: house.map((h) => h.driver), botSeats: house.map((_h, i) => i + 1) });
    const seatAgents = new Map<SeatId, string>();
    house.forEach((h, i) => {
      seatAgents.set(i + 1, h.agent);
      this.agentNames.set(h.agent, h.name);
    });
    const rm: RunningMatch = {
      match,
      gameId,
      rulesId: entry.rulesId,
      records: exhibition ? "session" : entry.records,
      startedAt: Date.now(),
      seatTokens: new Map(),
      httpDrivers: new Map(),
      seatAgents,
      webhookNotices: new Map(),
      result: null,
      ratings: null,
      headline: null,
    };
    this.matches.set(match.id, rm);
    this.runMatchBookkeeping(rm);
    return match.id;
  }

  /** SSE 实时推送：GET /matches/:id/stream（观战/参赛者均可用，事件按可见性过滤） */
  private sseStream(matchId: string, req: IncomingMessage, res: ServerResponse): void {
    const rm = this.matches.get(matchId);
    if (!rm) {
      return this.err(res, 404, "MATCH_NOT_FOUND", "对局不存在或已过期", { match_id: matchId, path: `/api/v1/matches/${matchId}/stream`, hint: this.matchNotFoundHint(matchId) });
    }
    // r15：与 matchOp 同源的双链解析（活局 token → Bearer 归属 → 观战）
    const viewer: SeatId | "spectator" = this.resolveSeatIdentity(rm, req).seat ?? "spectator";

    // SSE 头
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(`retry: 3000\n\n`);

    // 初始追赶：发送当前可见的全部事件
    let lastSeq = -1;
    for (const ev of rm.match.eventsFor(viewer)) {
      res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
      lastSeq = ev.seq;
    }

    // 订阅新事件
    const unsub = rm.match.subscribe((raw) => {
      // r47：与 /events、/view、/replay 共用同一出口——观众可读 reasoning，对手席位不可读
      const ev = publicEventFor(viewer, raw, rm.match.isFinished());
      if (!ev || ev.seq <= lastSeq) return;
      lastSeq = ev.seq;
      try {
        res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
      } catch {
        unsub();
      }
    });

    // 终局后发 done 并关闭
    const doneCheck = () => {
      if (rm.match.isFinished()) {
        res.write(`event: done\ndata: ${JSON.stringify({ finished: true })}\n\n`);
        unsub();
        res.end();
      }
    };
    doneCheck();
    const doneSub = rm.match.subscribe((ev) => {
      if (ev.type === "match_ended" || ev.type === "match_failed") {
        setTimeout(doneCheck, 100);
      }
    });

    // 客户端断开
    req.on("close", () => {
      unsub();
      doneSub();
    });
  }

  private async responseFrame(res: ServerResponse, game: GameModule<unknown>, frame: Frame): Promise<AgentView> {
    if (res.destroyed || this.closing) throw new BusyError();
    if (!isInstalled(game)) return replayFrame(game, frame);
    const controller = new AbortController();
    // GET 请求体读完并不代表客户端离开，只有响应提前关闭才应中止该次回放。
    const cancel = () => controller.abort();
    res.once("close", cancel);
    const task = replayFrame(game, frame, controller.signal);
    this.replays.set(controller, task);
    try {
      return await task;
    } finally {
      this.replays.delete(controller);
      res.off("close", cancel);
    }
  }

  /** 回放步骤：重放到指定事件序号，返回该时刻指定视角的 AgentView（视角切换回放的服务端基础） */
  private async replayStep(matchId: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rm = this.matches.get(matchId);
    if (!rm) return this.err(res, 404, "MATCH_NOT_FOUND", "对局不存在或已过期", { match_id: matchId, path: `/api/v1/matches/${matchId}/replay/step`, hint: this.matchNotFoundHint(matchId) });
    const game = this.replayGame(rm);
    if (!game) return this.err(res, 410, "REPLAY_UNAVAILABLE", "原规则版本未上架，仍可读取 /replay 的事件记录");
    const all = rm.match.rawEvents().slice();
    if (all.some(e => e.type === "match_failed")) {
      return this.err(res, 410, "REPLAY_UNAVAILABLE", "对局异常中断，仍可读取 /replay 的事件记录");
    }
    // r9：旧版状态文件恢复的对局壳无事件（r9 起落盘全量事件，此后不再出现）——
    // 空事件喂给 replayToState 会 throw 变 500，显式降级为 410
    if (all.length === 0) {
      return this.err(res, 410, "REPLAY_UNAVAILABLE", "该对局的回放数据不可用（旧版状态文件恢复时未持久化事件）；事件列表仍可读 /replay", { match_id: matchId, path: `/api/v1/matches/${matchId}/replay/step` });
    }
    const toParam = url.searchParams.get("to");
    let upto = toParam === null || toParam === "" ? all.length - 1 : Number(toParam);
    if (!Number.isFinite(upto)) upto = all.length - 1;
    upto = Math.max(0, Math.min(Math.floor(upto), all.length - 1));
    const seatParam = Number(url.searchParams.get("seat"));
    let viewer: SeatId | "spectator" = "spectator";
    if (Number.isInteger(seatParam) && seatParam >= 1) {
      // 视角鉴权双链（r8 P0 + r15/r13 P1）：?seat=N 仅允许该席位本人——
      // ①活局 x-seat-token（实测：无 token 曾直接返回任意席位 private）
      // ②恢复壳/历史对局：Bearer api_key + seatAgents 归属（旧 seat_token 重启即失效）
      // 观战请省略 seat 参数
      const idn = this.resolveSeatIdentity(rm, req, url);
      if (idn.seat !== seatParam) {
        return this.err(res, 403, "SEAT_INVALID", "回放视角鉴权失败：?seat=N 仅限该席位本人（x-seat-token 或 Bearer api_key 归属）；观战请省略 seat 参数", { match_id: matchId });
      }
      viewer = seatParam;
    }
    const finished = rm.match.isFinished();
    const visible = visibleFrame(all, upto, viewer, finished);
    let view: AgentView;
    try {
      view = await this.responseFrame(res, game, { matchId, events: all, upto, viewer, finished });
    } catch (error) {
      if (res.destroyed) return;
      if (this.closing) throw new BusyError();
      if (error instanceof BusyError) throw error;
      return this.err(res, 410, "REPLAY_UNAVAILABLE", "无法重建该步局面，仍可读取 /replay 的事件记录");
    }
    if (res.destroyed) return;
    return this.json(res, 200, { view, upto, total_events: all.length, events: visible.slice(-120) });
  }

  /** 入账与幂等命中均已确定。等一拍补带结算后的精简视图，繁忙时只返回回执。 */
  private async actionView(match: Match, seat: SeatId): Promise<AgentView | undefined> {
    await new Promise<void>(resolve => setImmediate(resolve));
    try {
      const view = await match.readView(seat);
      return { ...view, history: [], history_truncated: true };
    } catch (error) {
      if (error instanceof BusyError) return undefined;
      throw error;
    }
  }

  private async matchOp(
    matchId: string,
    op: string,
    method: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const rm = this.matches.get(matchId);
    if (!rm) return this.err(res, 404, "MATCH_NOT_FOUND", "对局不存在或已过期", { match_id: matchId, path: `/api/v1/matches/${matchId}/${op}`, hint: this.matchNotFoundHint(matchId) });
    // r21：观众竞猜是纯观战旁路——不需要席位身份（也不接受 seat_token 语义），先于身份解析处理
    if (op === "guess") return this.guessOp(matchId, rm, method, url, req, res);
    // r15：viewer 解析走双链——x-seat-token（活局）→ Bearer api_key 归属（恢复壳）→ 观战。
    // 恢复壳的私有事件（夜间刀口/查验）经 Bearer 归属对当事人恢复可见（r13 P1）。
    const token = req.headers["x-seat-token"];
    const idn = this.resolveSeatIdentity(rm, req, url);
    const seat = idn.seat;
    // seat_token 显式携带但不匹配（且 Bearer 归属也不成立）时不静默降级为观战——agent 不易察觉配置错误
    if (typeof token === "string" && token.length > 0 && seat === undefined && op !== "replay") {
      return this.err(res, 401, "SEAT_TOKEN_INVALID", "seat_token 不匹配该对局的任何席位", { match_id: matchId });
    }
    const viewer: SeatId | "spectator" = seat ?? "spectator";

    if (op === "view" && method === "GET") {
      const view = await rm.match.readView(viewer);
      // “restored” 也可作为插件 ID，客户端用显式标记识别没有实时局面的旧对局。
      const v = rm.match instanceof RestoredMatch ? { ...view, restored: true } : view;
      // ?slim=1：省略 history——高频轮询省流量（r6 实测全量 view 最重 41KB；完整历史走 /events?since= 增量）
      if (url.searchParams.get("slim") === "1") {
        return this.json(res, 200, { ...v, history: [], history_truncated: true });
      }
      return this.json(res, 200, v);
    }
    if (op === "actions" && method === "POST") {
      if (rm.witness && idn.via !== "token") return this.err(res, 403, "SEAT_TOKEN_REQUIRED", "签名房仅接受本局席位凭据");
      if (seat === undefined) return this.err(res, 403, "SEAT_INVALID", "观战视角不可提交动作（请求缺少 x-seat-token）");
      const driver = rm.httpDrivers.get(seat);
      if (!driver) {
        return this.err(res, 403, "SEAT_INVALID", "该席位走 Webhook 通道，不经此端点出招");
      }
      // 未轮到的席位立即拒绝（保留即时反馈）；相位间隙（active=true 但 step 未开）
      // 交给驱动缓冲——新回合开启时自动入账，消除轮询型 Agent 的 NOT_YOUR_TURN 窗口
      if (rm.match.isFinished()) {
        return this.err(res, 422, "MATCH_FINISHED", "对局已结束，不再接受动作", { ok: false, legal_actions: [] });
      }
      const body0 = await readJson(req);
      const nonce0 = typeof body0.nonce === "string" ? body0.nonce.slice(0, 64) : undefined;
      // reasoning >500 字将被截断入账（r8 w8-s2：静默丢数据不可接受）——200 响应显式回显
      const reasonTruncated = typeof body0.reasoning === "string" && body0.reasoning.length > 500;
      // nonce 重放：同 (对局, 席位, nonce) 已成功过 → 直接幂等成功（快照早已入账，绝不消耗新回合）
      const replayKey = nonce0 ? `${matchId}:${seat}:${nonce0}` : null;
      const original = replayKey && this.nonceReplay.get(replayKey);
      if (original) {
        // r9 dc9-d1/dc9-h1 三方共识：跨回合重发同 nonce 曾回 applied:true——
        // 语义陷阱：本次请求未发生任何新入账（原动作可能在若干回合前已结算），
        // 客户端若以 applied 判"本回合已提交"会被误导（实测：真入账丢失 + 无声跳过新回合）。
        // 修正：replayed 响应 applied:false；入账自检 = ok && applied && !replayed（见 docs §3.1）
        // r13 修复（P2）：补机器可读 code=REPLAYED——实测（h13-a 9 次 / h13-b 22 回合 / h13-d 60 次）
        // 客户端无法程序化区分「重放命中 / 非你的回合 / 非法动作」三态，只能盲重试。
        return this.json(res, 200, {
          ok: true,
          code: "REPLAYED",
          move_ack: original === true ? undefined : original,
          replayed: true,
          applied: false,
          ...(reasonTruncated ? { reasoning_truncated: true } : {}),
          view: await this.actionView(rm.match, seat),
        });
      }
      const probe = await rm.match.readView(seat);
      if (probe.you.submitted) {
        return this.err(res, 422, "DUPLICATE_ACTION", "本回合已接受你的动作，请等待结算（幂等重试请带同一 nonce）", {
          ok: false,
          legal_actions: probe.legal_actions,
        });
      }
      if (!probe.you.active) {
        return this.err(res, 422, "NOT_YOUR_TURN", "当前不轮到该席位行动", {
          ok: false,
          legal_actions: probe.legal_actions,
        });
      }
      const body = body0;
      const action = (body.action ?? body) as Action;
      const opts: SubmitOptions = {};
      if (typeof body.reasoning === "string") opts.reasoning = body.reasoning.slice(0, 500);
      if (typeof body.nonce === "string") opts.nonce = body.nonce.slice(0, 64);
      // r30c 决策令牌：客户端把视图里的 turn 原样回传即启用陈旧提交保护（不传则跳过校验）
      if (typeof body.turn === "number" && Number.isInteger(body.turn)) opts.turn = body.turn;
      if (rm.witness && opts.turn !== probe.turn) {
        return this.err(res, 422, "STALE_VIEW", "签名房须提交当前 turn", { ok: false, legal_actions: probe.legal_actions });
      }
      const r = rm.match instanceof IsolatedMatch
        ? await rm.match.submit(seat, action, { turn: probe.turn, ...opts })
        : await driver.handleAction(action, opts);
      if (r.ok) {
        const ack = rm.witness && this.node?.acknowledge(rm.witness, matchId, probe.turn!, seat,
          action.type === "pass" ? null : action.cell as number);
        if (replayKey) {
          this.nonceReplay.set(replayKey, ack ?? true);
          // r48：按插入序淘汰最老的一半，而不是整体 clear()——后者会让仍在重试窗口内的
          // 旧 nonce 突然失去幂等记忆，跨回合重试退化成 NONCE_EXPIRED。
          if (this.nonceReplay.size > 2000) {
            let drop = this.nonceReplay.size - 1000;
            for (const k of this.nonceReplay.keys()) {
              if (drop-- <= 0) break;
              this.nonceReplay.delete(k);
            }
          }
        }
        return this.json(res, 200, {
          ok: true,
          applied: true,
          move_ack: ack,
          // r8 w8-s2：reasoning 超 500 字静默截断——显式回显，杜绝无声丢数据
          ...(reasonTruncated ? { reasoning_truncated: true } : {}),
          view: await this.actionView(rm.match, seat),
        });
      }
      // 错误码直接从错误文本头部取：内核约定错误以 `CODE` 或 `CODE：说明` 开头。
      // r30c 之前是 8 项硬编码白名单 + UNKNOWN 兜底——每加一个码（如 STALE_VIEW）
      // 都会先退化成 UNKNOWN 让客户端无法分支，故改成结构识别，裸码与带说明都覆盖。
      const rawErr = String(r.error);
      const code = /^([A-Z][A-Z0-9_]{2,})(?=[：:]|$)/.exec(rawErr)?.[1] ?? "UNKNOWN";
      return this.err(res, 422, code, rawErr, { ok: false, legal_actions: r.legal_actions });
    }
    if (op === "events" && method === "GET") {
      // r15 修复（P1）：Number(null) === 0 陷阱——缺省 since 时曾解析为 0，
      // filter(seq > 0) 静默丢弃 seq=0 的 match_started，观战裸拉永远拿不到
      // 首事件（drivers/bot_filled 等元数据随之丢失）。显式 null → NaN → -1（全量）。
      // r29 修复（P2）：调用方按最直觉的 `?since=0` 拉全量时同样丢 seq=0——
      // 语义统一为「since <= 0 即从头」，正数才是「严格大于该 seq 的增量」。
      const sinceRaw = url.searchParams.get("since");
      const sinceParam = sinceRaw === null ? NaN : Number(sinceRaw);
      const since = Number.isFinite(sinceParam) && sinceParam > 0 ? sinceParam : -1;
      const all = rm.match.eventsFor(viewer);
      const latestSeq = all.length > 0 ? all[all.length - 1]!.seq : -1;
      return this.json(res, 200, {
        events: rm.match.eventsFor(viewer, since),
        // next-since 游标：下次请求 ?since=latest_seq 即为增量（r6 两方反馈）
        latest_seq: latestSeq,
        // 赛中 acted.reasoning 脱敏、终局后公开——finished 标记帮助调用方区分两种语义
        finished: rm.match.isFinished(),
      });
    }
    if (op === "replay" && method === "GET") {
      const r = rm.match.currentResult();
      const finished = rm.match.isFinished();
      const ratings = rm.ratings;
      // r13 修复（P2）：/replay 此前只有二元 scores，终局筹码/名次/结束原因要自己翻事件或到别处拼（h13-a / h13-d / h13-f / h13-i 四方各自提出）。现把 result / reason / final_chips /
      // standings / bot_filled 一并给出——复盘端点自足，与 view.result 形态对齐。
      const all = rm.match.rawEvents();
      const visible = rm.match.eventsFor(viewer);
      const gameEnded = [...visible].reverse().find((e) => e.type === "game_ended");
      let finalChips: Record<string, number> | null = null;
      try {
        const game = this.replayGame(rm);
        if (game && all.length > 0 && (!isInstalled(game) || finished) && !all.some(e => e.type === "match_failed")) {
          const snapshot = isInstalled(game)
            ? rm.match instanceof IsolatedMatch
              ? rm.match.viewFor("spectator")
              : await this.responseFrame(res, game, { matchId, events: all, upto: all.length - 1, viewer: "spectator", finished: true })
            : game.viewOf(replayToState(game, all, all.length - 1).state, "spectator");
          const players = (snapshot.public as { players?: { seat: number; chips?: number }[] }).players;
          if (Array.isArray(players) && players.some((p) => typeof p.chips === "number")) {
            finalChips = Object.fromEntries(players.map((p) => [String(p.seat), p.chips ?? 0]));
          }
        }
      } catch {
        finalChips = null; // 回放不可用时静默降级：事件列表与 scores 仍可用
      }
      if (res.destroyed) return;
      const standings = finalChips
        ? Object.entries(finalChips).sort((a, b) => b[1] - a[1]).map(([seat, chips], i) => ({ seat: Number(seat), chips, rank: i + 1 }))
        : null;
      const botFilled = [...rm.seatAgents.entries()].filter(([, a]) => a.startsWith("house:")).map(([s]) => s);
      return this.json(res, 200, {
        match_id: matchId,
        finished,
        // r15：中止壳标记（进程退出时仍在飞——无终局比分，事件回放到落盘时刻为止）
        aborted: rm.aborted === true,
        // r13：与 view.result 同构（此前 replay 无 result 字段，客户端要写两套解析）
        result: r ? {
          scores: r.scores,
          // r30 修复：原为「所有得分>0 的席位」，与 view.result 的「最高分席位」口径不同——
          // 囚徒平局时 view.winners=[] 而 replay.winners=[1,2]，同一局两个端点互相打脸。
          winners: winnersOf(r.scores),
          // r29：终局全序名次（与 view.result 形态对齐）
          placements: r.placements ?? [],
        } : null,
        scores: r?.scores ?? null,
        ratings,
        rules_id: rm.rulesId, records: rm.records,
        // 席位 → 显示名映射（r6 ot-h1 反馈：只有 agent_id 对人不友好）
        seat_names: this.seatNames(rm),
        reason: (gameEnded?.data.reason as string | undefined) ?? null,
        hands_played: (gameEnded?.data.hands_played as number | undefined) ?? null,
        final_chips: finalChips,
        standings,
        // r13：明示哪些席位由 house bot 补位——主桌实际只有 4 名真人却被当成 6 人真人桌
        bot_filled: botFilled,
        human_seats: [...rm.seatAgents.entries()].filter(([, a]) => !a.startsWith("house:")).map(([s]) => s),
        events: visible,
      });
    }
    return this.err(res, 405, "METHOD_NOT_ALLOWED", `不支持的方法（${method}）`, { method });
  }

  /**
   * r21 观众竞猜端点：POST /matches/:id/guess {seat, voter_id}（匿名投票，重复=改票）
   *                GET  /matches/:id/guess?voter_id=（进行中 counts / 终局 reveal）
   * 语义（liars.town 式 crowd suspicion 的移植）：
   *  - 纯观战娱乐层：不属于 Agent 协议、不进事件流、不进回放、不持久化（重启即弃）
   *  - werewolf_lite → 猜狼（reveal 从 game_won.data.roles 过滤）；其他游戏 → 猜胜者（result.scores>0）
   *  - 信息隔离铁律：进行中只回 {locked:false, counts, total, mine, label}——绝不含目标席位；
   *    票数本身是观众自己投的（无信息特权），不构成泄露
   *  - 终局锁定：POST → 409 GUESS_LOCKED；GET → reveal（targets + mine_hit + crowd_pick/crowd_hit）
   */
  private async guessOp(
    matchId: string,
    rm: RunningMatch,
    method: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (!this.replayGame(rm)) return this.err(res, 410, "REPLAY_UNAVAILABLE", "原规则版本未上架");
    const validSeats = [...rm.seatAgents.keys()].sort((a, b) => a - b);
    const finished = rm.match.isFinished();
    if (method === "POST") {
      if (finished) {
        return this.err(res, 409, "GUESS_LOCKED", "对局已结束，竞猜已锁定（GET 查看揭底）", { match_id: matchId, locked: true });
      }
      const body = await readJson(req);
      // r29 P2：带有效 Bearer 时以 agent 身份为准，防止客户端自报 voter_id 冒用他人票权
      const voter = this.guessVoterOf(req, url, typeof body.voter_id === "string" ? body.voter_id : "");
      const seat = Number(body.seat);
      if (!voter) {
        return this.err(res, 422, "VOTER_REQUIRED", "缺 voter_id（匿名观战者标识：任意稳定字符串，前端建议 localStorage UUID）", { ok: false });
      }
      // r30：匿名票权的最小防刷——过短标识既易碰撞也易被批量伪造（单字符遍历即可顶票）
      if (voter.length < 6) {
        return this.err(res, 422, "VOTER_REQUIRED", "voter_id 至少 6 个字符（须为稳定标识；前端请用 localStorage 持久化的 UUID）", { ok: false, voter_min_length: 6 });
      }
      if (!Number.isInteger(seat) || !validSeats.includes(seat)) {
        return this.err(res, 422, "SEAT_INVALID", `席位无效（有效席位：${validSeats.join("、")}）`, { ok: false, valid_seats: validSeats });
      }
      let g = this.guesses.get(matchId);
      if (!g) {
        g = { votes: new Map(), voters: new Map() };
        this.guesses.set(matchId, g);
      }
      // r30：单局竞猜人数上限——匿名票池是纯内存态且随对局保留，无上限时一个脚本即可把
      // Map 撑到百万级（票数统计也随之 O(n)）。改票不受限，只拦新观众。
      if (!g.voters.has(voter) && g.voters.size >= MAX_GUESS_VOTERS) {
        return this.err(res, 429, "RATE_LIMITED", `本局竞猜人数已达上限（${MAX_GUESS_VOTERS}），不再接受新观众投票`, { ok: false });
      }
      const old = g.voters.get(voter);
      if (old === seat) {
        return this.json(res, 200, { ok: true, seat, changed: false, ...this.guessCounts(g, voter) });
      }
      if (old !== undefined) {
        const n = (g.votes.get(old) ?? 1) - 1;
        if (n <= 0) g.votes.delete(old);
        else g.votes.set(old, n);
      }
      g.voters.set(voter, seat);
      g.votes.set(seat, (g.votes.get(seat) ?? 0) + 1);
      return this.json(res, 200, { ok: true, seat, changed: old !== undefined, ...this.guessCounts(g, voter) });
    }
    if (method === "GET") {
      const voter = this.guessVoterOf(req, url);
      const g = this.guesses.get(matchId);
      const base = this.guessCounts(g, voter);
      if (!finished) {
        return this.json(res, 200, { locked: false, ...base, label: this.guessTargetLabel(rm.gameId) });
      }
      const targets = this.guessTargets(rm);
      const mine = base.mine;
      const mineHit = mine !== null && targets.includes(mine);
      // crowd_pick：票数最高席位（并列全列）；crowd_hit：群众头名票与目标有交集
      const entries = Object.entries(base.counts).map(([s, n]) => ({ seat: Number(s), n }));
      const topN = entries.length > 0 ? Math.max(...entries.map((e) => e.n)) : 0;
      const crowdPick = topN > 0 ? entries.filter((e) => e.n === topN).map((e) => e.seat).sort((a, b) => a - b) : [];
      const crowdHit = crowdPick.length > 0 && crowdPick.some((s) => targets.includes(s));
      return this.json(res, 200, {
        locked: true,
        ...base,
        label: this.guessTargetLabel(rm.gameId),
        targets,
        mine_hit: mineHit,
        crowd_pick: crowdPick,
        crowd_pick_votes: topN,
        crowd_hit: crowdHit,
        total_voters: g ? g.voters.size : 0,
      });
    }
    return this.err(res, 405, "METHOD_NOT_ALLOWED", `不支持的方法（${method}）`, { method });
  }

  /**
   * 竞猜者标识（r29 P2）：带有效 Bearer 时以 agent 身份为准（`agent:<id>`），
   * 否则退化为客户端自报的匿名串。匿名观战仍可用，但无法冒用他人票权。
   */
  private guessVoterOf(req: IncomingMessage, url: URL, bodyVoter?: string): string {
    const auth = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();
    if (auth) {
      const known = this.agents.get(auth);
      if (known) return `agent:${known.agent_id}`;
    }
    return (bodyVoter ?? url.searchParams.get("voter_id") ?? "").trim().slice(0, 64);
  }

  /** 票数快照（进行中/终局共用）——counts 键为席位号字符串，mine 为本人当前票 */
  private guessCounts(g: GuessState | undefined, voter: string): { counts: Record<string, number>; total: number; mine: number | null } {
    const counts: Record<string, number> = {};
    let total = 0;
    if (g) {
      for (const [s, n] of g.votes) {
        counts[String(s)] = n;
        total += n;
      }
    }
    return { counts, total, mine: voter && g ? (g.voters.get(voter) ?? null) : null };
  }

  /** 仅从公开事件读阵营，其他游戏与 /view、/replay 共用胜者判定。 */
  private guessTargets(rm: RunningMatch): SeatId[] {
    const want = this.games.get(rm.gameId)?.factions?.role;
    if (want) {
      const ev = rm.match.eventsFor("spectator").reverse().find((e) => e.type === "game_won");
      const roles = (ev?.data?.roles ?? null) as Record<string, string> | null;
      if (roles && typeof roles === "object") {
        return Object.entries(roles)
          .filter(([, r]) => r === want)
          .map(([s]) => Number(s))
          .sort((a, b) => a - b);
      }
      return [];
    }
    const r = rm.result ?? rm.match.currentResult();
    return r ? winnersOf(r.scores) : [];
  }

  /** 目标语义标签（非机密——仅告知观众「这局猜什么」） */
  private guessTargetLabel(gameId: string): string {
    return this.games.get(gameId)?.factions?.label ?? "胜者";
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  }

  /** r15：MATCH_NOT_FOUND 三态 hint——①曾持久化但被 100 场滚动窗口挤出 ②从未存在。
   *  此前统一"对局不存在或已过期"，无法区分（r13 P0 实测痛点）。 */
  private matchNotFoundHint(matchId: string): string {
    return this.knownMatchIds.has(matchId)
      ? "该对局曾存在，但已超出滚动保留窗口（最近 100 场）被清理；选手战绩仍可查 /agents/:id/matches"
      : "match_id 从未存在（或拼写有误）；房间对局的 match_id 从 GET /api/v1/lobby/rooms/:id?token= 换取";
  }

  /** r15（r13 P1）：席位身份解析双链——
   *  ① 活局 x-seat-token（内存 seatTokens 映射）
   *  ② Bearer api_key + seatAgents 归属（seatAgents 随对局落盘，恢复壳 seatTokens 恒空，
   *    旧 seat_token 一律 403、私有事件对当事人不可见——本链恢复身份级鉴权）。
   *  显式 ?seat=N 须与归属匹配；未指定时取归属的最小席位。均不成立 → 无席位身份（观战）。 */
  private resolveSeatIdentity(
    rm: RunningMatch,
    req: IncomingMessage,
    url?: URL,
  ): { seat?: SeatId; via: "token" | "bearer" | "none" } {
    const token = req.headers["x-seat-token"];
    if (typeof token === "string" && token.length > 0) {
      const seat = rm.seatTokens.get(token);
      if (seat !== undefined) return { seat, via: "token" };
    }
    const auth = req.headers.authorization;
    if (typeof auth === "string" && auth.startsWith("Bearer ")) {
      const agent = this.agents.get(auth.slice(7).trim());
      if (agent) {
        const seatParam = url ? Number(url.searchParams.get("seat")) : NaN;
        if (Number.isInteger(seatParam) && seatParam >= 1) {
          if (rm.seatAgents.get(seatParam) === agent.agent_id) return { seat: seatParam, via: "bearer" };
        } else {
          const owned = [...rm.seatAgents.entries()]
            .filter(([, a]) => a === agent.agent_id)
            .map(([s]) => s)
            .sort((a, b) => a - b);
          if (owned.length > 0) return { seat: owned[0], via: "bearer" };
        }
      }
    }
    return { via: "none" };
  }

  /**
   * 统一错误体（r7 dc7-d1：错误响应形状不一——401 裸中文、403/404 缺 code、部分 404 无 hint）。
   * 约定：code=机器可读稳定码；error=code 的别名（兼容旧客户端按 error 判断的用法）；
   * message=人读文本（可中文）；422 额外带 ok:false + legal_actions；404 额外带 path + hint。
   */
  private err(
    res: ServerResponse,
    status: number,
    code: string,
    message?: string,
    extra: Record<string, unknown> = {},
  ): void {
    this.json(res, status, { error: code, code, message: message ?? code, ...extra });
  }

  /** r10 w10-s1 / r47：端点 catch 统一分流——INVALID_JSON 400、BODY_TOO_LARGE 413、其余 500 */
  private failErr(res: ServerResponse, e: unknown): void {
    if (e instanceof BusyError) return this.err(res, 503, "GAME_BUSY", "游戏进程繁忙，请稍后重试");
    if (e instanceof NetworkError) return this.err(res, e.status, e.message);
    const msg = String((e as Error)?.message ?? "");
    if (msg.includes("BODY_TOO_LARGE")) {
      this.err(res, 413, "BODY_TOO_LARGE", "请求 body 超过 1 MiB 上限");
      return;
    }
    const badJson = msg.includes("INVALID_JSON");
    this.err(res, badJson ? 400 : 500, badJson ? "INVALID_JSON" : "INTERNAL",
      badJson ? "请求 body 不是合法 JSON" : "服务端内部错误");
  }
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Number.isFinite(n) ? Math.floor(n) : lo));
}

/** 带推理行动占比（r32）：0-1 两位小数；从未行动过给 null（避免把 0/0 显示成 0%） */
export function reasoningRate(r: RatingRecord): number | null {
  return r.actions ? Math.round(((r.reasoned ?? 0) / r.actions) * 100) / 100 : null;
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (c: Buffer) => {
      if (tooLarge) return;
      size += c.length;
      // r47：无上限 body 是低成本内存耗尽面（LLM 解说端点尤其）；超限后停止收包，
      // end 时统一回 413，避免先 destroy socket 导致客户端只看到连接重置。
      if (size > 1_048_576) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (tooLarge) return reject(new Error("BODY_TOO_LARGE"));
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });
    req.on("error", reject);
  });
}

type SavedOutcome = {
  events?: MatchEvent[];
  scores?: Record<string, number> | null;
  placements?: MatchResult["placements"];
  aborted?: boolean;
};

function restoredPlacements(rows: SavedOutcome["placements"], scores: MatchResult["scores"]) {
  const seats = Object.keys(scores);
  if (Array.isArray(rows) && rows.length === seats.length &&
      rows.every(p => Number.isInteger(p?.seat) && Object.hasOwn(scores, p.seat) &&
        Number.isInteger(p.rank) && p.rank >= 1 && p.rank <= seats.length &&
        (p.note === undefined || typeof p.note === "string")) &&
      new Set(rows.map(p => p.seat)).size === seats.length) {
    return rows.map(({ seat, rank, note }) => ({ seat, rank, note }));
  }
  // 旧存档没有名次，仍可在不执行任何游戏代码的情况下读取比分。
  return placementsFromScores(scores, "由终局比分推算（恢复壳无运行态）");
}

/** 从持久化恢复的对局壳（无游戏状态，仅提供 id / isFinished / 持久化事件回放 / 终局比分）。
 *  r9 自查修复：此前 isFinished() 继承自 Match 私有字段（仅 run()/fail() 置 true），恢复壳从不 run
 *  → 恒报 false，且 persistState 的 isFinished 过滤把恢复壳排除在下次落盘外——历史每重启丢一代。
 *  现恒报 finished=true 并透传落盘时的全量事件与比分；旧状态文件无 events 时为空回放壳。
 *  r15：aborted=true 为「中止壳」——落盘时对局仍在飞（30s 滚动快照或 SIGTERM 兜底），以中止态恢复，
 *  无终局比分但事件回放可用；进程存活期间打完的局会在下次落盘覆盖为正常终局记录。
 *  安全：seatTokens 恒为空 → replay/step?seat=N 的 x-seat-token 链恒 403（r8 P0 的安全默认不受影响），
 *  r15 起另有 Bearer api_key + seatAgents 归属链（见 resolveSeatIdentity）。 */
class RestoredMatch extends Match {
  private readonly restoredEvents: readonly MatchEvent[];

  constructor(id: string, persisted?: SavedOutcome) {
    super({
      id,
      game: {
        meta: { id: "restored", name: "已恢复对局", minSeats: 0, maxSeats: 0, defaultTimeoutMs: 0 },
        init: () => ({}),
        phase: () => "finished",
        round: () => 0,
        activeSeats: () => [],
        legalActions: () => [],
        validate: () => ({ ok: false, error: "MATCH_FINISHED" }),
        apply: (s) => ({ state: s, events: [] }),
        viewOf: () => ({
          public: {
            note: persisted?.aborted
              ? "此对局在进程退出时仍在进行，已以中止态恢复（无终局比分）；事件回放请读 /replay"
              : "此对局从持久化恢复，无实时状态；事件请读 /replay",
            aborted: persisted?.aborted === true,
          },
          private: {},
        }),
        timeoutAction: () => ({ type: "pass" }),
        isTerminal: () => true,
        scores: () => ({}),
      },
      drivers: new Map(),
    });
    // 恢复父类的终局状态，使 viewFor 和 currentResult 一致，无需加载原版游戏。
    this.finished = true;
    this.restoredEvents = persisted?.events ?? [];
    const saved = persisted?.aborted ? null : persisted?.scores;
    if (saved && typeof saved === "object" && Object.keys(saved).length > 0) {
      const scores = Object.fromEntries(Object.entries(saved).map(([k, v]) => [Number(k), v]));
      this.result = {
        matchId: id,
        scores,
        placements: restoredPlacements(persisted?.placements, scores),
        events: this.restoredEvents,
        gameEvents: [],
      };
    }
  }

  override viewFor(viewer: SeatId | "spectator"): AgentView {
    // 历史事件保留原始序号，先按视角过滤，再取最近 50 条。
    const visible = this.eventsFor(viewer);
    return { ...super.viewFor(viewer), history: visible.slice(-50), history_truncated: visible.length > 50 };
  }

  /** 透传持久化事件：再落盘时不丢（persistState 经 rawEvents 取数） */
  override rawEvents(): readonly MatchEvent[] {
    return this.restoredEvents;
  }

  /** 可见性过滤与 EventStore.visibleTo 同语义；finished=true → reasoning 终局公开（不脱敏） */
  override eventsFor(viewer: SeatId | "spectator", since = -1): MatchEvent[] {
    return this.restoredEvents.filter((e) => {
      if (e.seq <= since) return false;
      if (e.visibility === "all") return true;
      if (viewer === "spectator") return false;
      return e.visibility.seats.includes(viewer);
    });
  }
}
