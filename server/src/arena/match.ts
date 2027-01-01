/**
 * Match 执法器：内核心脏（规划 §5 架构 - Arena Core）
 * 职责：驱动游戏状态机、回合执法、超时默认动作、动作校验、事件记录、视图组装
 * 设计要点：
 *  - SeatDriver 与协议同构（view → submit），远程 Agent 只需一个 HTTP 适配器即可接入
 *  - validate 先行（协议 422 语义），apply 只接受已验证动作
 *  - 同时相位的动作按座位号顺序应用，保证确定性
 *  - 驱动崩溃/超时一律兜底，比赛永不卡死（容错优先）
 */

import type { Action, AgentView, MatchEvent, SeatId, SubmitOptions, SubmitResult } from "../protocol.ts";
import type { GameModule } from "../games/types.ts";
import { mulberry32, randomSeed } from "../rng.ts";
import type { Rng } from "../rng.ts";
import { EventStore } from "./event-store.ts";
import { randomId, withTimeout } from "../util.ts";

export interface SeatDriver {
  name: string;
  /** 收到自己的 AgentView，通过 submit 提交动作（opts.reasoning 进入回放、opts.nonce 幂等重试）；非法提交会收到错误可重试 */
  act(view: AgentView, submit: (action: Action, opts?: SubmitOptions) => SubmitResult): Promise<void>;
  /**
   * r30：本 step 的驱动已超时/异常时，丢弃驱动侧残留的挂起态。
   * 内核用 withTimeout 竞速 act()，超时只是不再等它——驱动内部若仍留着上一 step 的
   * submit 闭包（HTTP 驱动的 pending），相位间隙到达的 POST 会被提交进**已结算的旧 step**：
   * 动作按旧回合入账、nonce 绑定旧 turnSeq（跨 step 重试即 NONCE_EXPIRED），
   * 且该动作依据的是过期视图。实现本钩子即可在超时时清掉。
   */
  reset?(): void;
}

export interface RecordedGameEvent {
  type: string;
  data: Record<string, unknown>;
}

export interface MatchResult {
  matchId: string;
  scores: Record<SeatId, number>;
  /** r29：终局全序名次 */
  placements: { seat: SeatId; rank: number; note?: string }[];
  events: readonly MatchEvent[];
  gameEvents: RecordedGameEvent[];
}

export interface MatchOptions {
  id?: string;
  game: GameModule<unknown>;
  drivers: Map<SeatId, SeatDriver>;
  seed?: number;
  /** 覆盖游戏的默认超时（测试用） */
  timeoutMs?: number;
  /** 开局宽限：第一步的 deadline 额外延长（给 Agent 写驱动脚本的时间） */
  graceMs?: number;
  /** 相位最短持续时长：防止 bot 秒应导致相位闪过（观战/轮询不可见） */
  minPhaseMs?: number;
  /** r13：house bot 补位的席位号——写入 match_started 的 human_seats / bot_filled，供选手与复盘识别"这桌有多少真人" */
  botSeats?: SeatId[];
}

/** 组装 AgentView（Match 实时视图与回放步骤视图共用；viewOf 是信息隔离唯一出口） */
export function composeAgentView(opts: {
  game: GameModule<unknown>;
  state: unknown;
  matchId: string;
  viewer: SeatId | "spectator";
  visible: MatchEvent[];
  finished: boolean;
  deadlineMs: number | null;
  /** 本席位本回合是否已提交（防重复提交的即时信号） */
  youSubmitted?: boolean;
  /** 决策令牌（r30c）：本视图对应的可提交回合；回放步骤视图不传 */
  turn?: number;
  /** 本相位已提交（含超时默认）的座位——viewOf ctx 的数据源（r7：day_vote votes_cast 曾因读 s.votes 恒空） */
  submittedSeats?: SeatId[];
  ownAction?: Action;
  result?: {
    scores: Record<SeatId, number>;
    winners: SeatId[];
    /** r29：终局全序名次（多模型对照实验的最小可观测单元） */
    placements?: { seat: SeatId; rank: number; note?: string }[];
  } | null;
}): AgentView {
  const snap = opts.game.viewOf(
    opts.state,
    opts.viewer,
    opts.submittedSeats ? {
      submittedSeats: opts.submittedSeats,
      ...(opts.ownAction && { ownAction: structuredClone(opts.ownAction) }),
    } : undefined,
  );
  const active = opts.finished ? [] : opts.game.activeSeats(opts.state);
  // 显式收窄：typeof === "number" 才能让 TS 把席位当 SeatId 用（isSeat 布尔无法收窄 opts.viewer）
  const seatViewer: SeatId | null = typeof opts.viewer === "number" ? opts.viewer : null;
  const submitted = opts.youSubmitted === true;
  // r29 P1 修复：已交动作者在本相位退出活跃集，且 legal_actions 必须为空。
  // 此前同时相位（day_vote / 卧底 vote / 囚徒）提交后仍 active=true 且继续兜售动作，
  // 按视图机械执行的 Agent 必然重复提交吃 422——四人独立撞到，一人自建脚本绕过。
  //
  // r30 校正：曾试图用 `multiActionPhase` 对狼人杀夜间（密语后再出刀）开豁免，
  // 但内核的 received 是「每 step 每席一动作」——同一 step 内视图说 active=true 而
  // trySubmit 必拒（received.has），网关更会以 DUPLICATE_ACTION + 非空 legal_actions
  // 回应（自相矛盾的错误体）。而跨 step 时 activeSeats 本就会让该席位重新活跃
  // （密语不写 nightActions），无需视图层矫饰。故删除该豁免：视图严格只表达
  // 「此刻提交会被内核接受」。
  const canAct =
    seatViewer !== null && !opts.finished && active.includes(seatViewer) && !submitted;
  const alive = seatViewer !== null ? opts.game.seatAlive?.(opts.state, seatViewer) : undefined;
  // status：让"没轮到我 / 我已出局 / 已终局"三种此前同形的状态可区分（r29 P2）
  const status: "active" | "waiting" | "eliminated" | "finished" | "spectator" = seatViewer === null
    ? "spectator"
    : opts.finished
      ? "finished"
      : canAct
        ? "active"
        : alive === false
          ? "eliminated"
          : "waiting";
  return {
    protocol: "arena/v0",
    match_id: opts.matchId,
    game: opts.game.meta.id,
    phase: opts.game.phase(opts.state),
    round: opts.game.round(opts.state),
    deadline_ms: opts.deadlineMs,
    // 倒计时推荐读 ms_remaining（deadline_ms 是绝对 epoch 毫秒）；null = 当前无执法时限
    ms_remaining: opts.deadlineMs !== null ? Math.max(0, opts.deadlineMs - Date.now()) : null,
    you: {
      seat: opts.viewer === "spectator" ? -1 : opts.viewer,
      active: canAct,
      submitted,
      status,
      ...(status === "eliminated" ? { eliminated: true } : {}),
    },
    public: snap.public,
    private: snap.private,
    // 活跃与法表严格同源：active=false 时绝不兜售动作（消除"照 legal_actions 交"的诱导）
    legal_actions: canAct && seatViewer !== null ? opts.game.legalActions(opts.state, seatViewer) : [],
    history: opts.visible.slice(-50),
    history_truncated: opts.visible.length > 50,
    ...(opts.turn !== undefined ? { turn: opts.turn } : {}),
    // 终局附比分与胜者（一次性判定的便捷出口；对局中为 null）
    result: opts.result ?? null,
  };
}

/**
 * 按终局比分推算名次（无游戏 state 时的兜底口径）。
 * 契约：rank 从 1 起、**同分并列同一 rank**、下一名次按位次跳过（1,1,3）。
 * r30c 修复：原实现用 `rank: i+1` 直接给严格序——黑白棋（唯一未实现 placements 的游戏）
 * 和平时两边都是 0.5 分，却被排成第 1 名与第 2 名，与 winnersOf 的「平局返回空」、
 * 与协议「同 rank 并列」同时矛盾：一场平局在名次榜上凭空长出一个亚军。
 */
export function placementsFromScores(
  scores: Record<SeatId, number>,
  note?: string,
): { seat: SeatId; rank: number; note?: string }[] {
  const seats = Object.keys(scores).map(Number).sort((a, b) => (scores[b] ?? 0) - (scores[a] ?? 0) || a - b);
  let rank = 0;
  let prev: number | null = null;
  return seats.map((seat, i) => {
    const sc = scores[seat] ?? 0;
    if (prev === null || sc !== prev) {
      rank = i + 1;
      prev = sc;
    }
    return { seat, rank, note };
  });
}

/** 终局名次：优先用游戏自实现的 placements；未实现则按 scores 降序 + 座位号升序兜底（r29） */
export function placementsOf(
  game: GameModule<unknown>,
  state: unknown,
  seats: SeatId[],
  scores: Record<SeatId, number>,
): { seat: SeatId; rank: number; note?: string }[] {
  const custom = game.placements?.(state);
  if (custom && custom.length > 0) return custom;
  // 以 seats 为准（保证覆盖全部席位，即使 scores 缺键——缺键按 0 分处理）
  const full: Record<SeatId, number> = {};
  for (const s of seats) full[s] = scores[s] ?? 0;
  return placementsFromScores(full);
}

/** 终局胜者：取最高分席位；最高分 ≤0.5 视为平局返回空（协议约定「平局 winners 为空」） */
export function winnersOf(scores: Record<SeatId, number>): SeatId[] {
  let max = 0;
  for (const v of Object.values(scores)) max = Math.max(max, v);
  // r30：判据曾是 max>0，导致「全员 0.5」的平局（囚徒双背叛 / 黑白棋均势）被算成全员胜
  if (max <= 0.5) return [];
  return Object.entries(scores)
    .filter(([, v]) => v === max)
    .map(([k]) => Number(k));
}

/**
 * 对外事件出口：所有实时/回放端点共用的可见性 + 推理脱敏规则。
 * r47 定标：reasoning 属于观众可读内容，但赛中只对「观众」与「推理作者本人」开放；
 * 其他席位看不到（防竞技泄露）。前端负责默认折叠、点击展开，数据层只负责权限边界。
 * 返回 null 表示该事件对此 viewer 完全不可见。
 */
export function publicEventFor(
  viewer: SeatId | "spectator",
  ev: MatchEvent,
  finished: boolean,
): MatchEvent | null {
  if (ev.visibility !== "all") {
    if (viewer === "spectator") return null;
    if (!ev.visibility.seats.includes(viewer)) return null;
  }
  // 赛中种子可决定私有估值等未公开信息。原始事件保留种子供裁判重放。
  if (!finished && ev.type === "match_started") {
    const { seed: _seed, ...data } = ev.data;
    return { ...ev, data };
  }
  if (finished || ev.type !== "acted" || ev.data.reasoning === undefined) return ev;
  const actor = ev.data.seat;
  if (viewer === "spectator" || viewer === actor) return ev;
  const { reasoning: _stripped, ...rest } = ev.data;
  return { ...ev, data: rest };
}

export class Match {
  readonly id: string;
  readonly seats: SeatId[];
  private readonly game: GameModule<unknown>;
  private readonly drivers: Map<SeatId, SeatDriver>;
  private readonly seed: number;
  private readonly timeoutMs: number;
  private readonly graceMs: number;
  private readonly minPhaseMs: number;
  /** r13：house bot 补位的席位集合（写入 match_started.bot_filled / human_seats） */
  private readonly botSeats: Set<SeatId>;
  private firstStep = true;
  private readonly rng: Rng;
  protected readonly store = new EventStore();
  private readonly gameEvents: RecordedGameEvent[] = [];
  private state!: unknown;
  private started = false;
  protected finished = false;
  private lastPhaseKey = "";
  private received = new Map<SeatId, Action>();
  private reasons = new Map<SeatId, string>();
  /** 每座位动作入账时刻（epoch ms）：写入 acted.submitted_at——观测定时分析（r7 w7 反馈：批量结算的 ts 全相同，区分不了先后提交） */
  private submittedAt = new Map<SeatId, number>();
  /** nonce → {seat, turn}：幂等重试绑定回合——跨回合重试不再是隐式成功 */
  private nonceOwners = new Map<string, { seat: SeatId; turn: number }>();
  /** 回合序号：每次 step() 递增，用于 nonce 与回合绑定 */
  protected turnSeq = 0;
  /** 当前是否处在某个 step 的收集窗口内（step() 开头置 true、收尾置 false） */
  private inStep = false;
  private turnDeadline: number | null = null;
  protected result: MatchResult | null = null;

  constructor(opts: MatchOptions) {
    this.id = opts.id ?? randomId("m");
    this.game = opts.game;
    this.drivers = opts.drivers;
    this.seed = opts.seed ?? randomSeed();
    this.timeoutMs = opts.timeoutMs ?? opts.game.meta.defaultTimeoutMs;
    this.graceMs = opts.graceMs ?? 0;
    this.minPhaseMs = opts.minPhaseMs ?? 0;
    this.rng = mulberry32(this.seed);
    this.seats = [...opts.drivers.keys()].sort((a, b) => a - b);
    this.botSeats = new Set(opts.botSeats ?? []);
  }

  async run(): Promise<MatchResult> {
    if (this.started) throw new Error("match already run");
    this.started = true;
    try {
      return await this.runGame();
    } catch {
      // 插件可能在初始化、生成视图或结算时抛错。异常文本可能含有私有局面。
      return this.fail("游戏模块运行异常", false);
    }
  }

  private async runGame(): Promise<MatchResult> {
    this.state = this.game.init([...this.seats], this.rng);
    // r13 修复（P1）：明示本局真人/补位构成——房间强制开局时 bot 补位曾让人误以为是满员真人桌（主桌 4 真人 + 2 bot）
    const bot = this.botSeats;
    this.store.append("match_started", {
      seed: this.seed,
      game: this.game.meta.id,
      seats: this.seats,
      drivers: this.seats.map((s) => this.drivers.get(s)?.name ?? "?"),
      bot_filled: this.seats.filter((s) => bot.has(s)),
      human_seats: this.seats.filter((s) => !bot.has(s)),
    });
    // r13 修复：初始事件钩子——init 产生的开局事件（首手发牌/盲注）入账，
    // 纯事件流重建首手账本不再缺手（P1：首手 30 筹码账本误差）
    const init0 = this.game.initialEvents?.(this.state);
    if (init0) {
      for (const ev of init0) {
        this.store.append(ev.type, ev.data ?? {}, ev.visibility ?? "all");
        this.gameEvents.push({ type: ev.type, data: ev.data ?? {} });
      }
    }
    for (;;) {
      if (this.finished || this.game.isTerminal(this.state)) break;
      this.announcePhase();
      const active = this.game.activeSeats(this.state);
      if (active.length === 0) {
        // r48：无行动者且未终局属于游戏模块缺陷，必须走 fail() 优雅收口；
        // 直接 throw 会逃出 run()，网关只 console.error → 僵尸对局（无 result / 无 Elo）。
        this.fail("无行动者但未终局（游戏模块缺陷）");
        break;
      }
      const stepStart = Date.now();
      await this.step(active);
      // 相位节奏：bot 秒应导致相位闪过时，强制保持最短可见时长
      const stepDur = Date.now() - stepStart;
      if (
        this.minPhaseMs > 0 &&
        !this.finished &&
        !this.game.isTerminal(this.state) &&
        stepDur < this.minPhaseMs
      ) {
        await new Promise((r) => setTimeout(r, this.minPhaseMs - stepDur));
      }
    }
    // fail() 已判定终局（内核/游戏模块异常）时直接返回它，不再对可能已损坏的状态二次取分。
    // r30 修复：原实现无条件 game.scores(state) —— 状态损坏时此处二次抛错 → run() reject
    // → 网关的 catch 只 console.error → rm.result 恒 null，对局对外显示「已结束」却
    // 没有比分、没有 headline、不结算 Elo（僵尸终局）。
    if (this.result) return this.result;
    const scores = this.readScores();
    if (!scores) return this.fail("游戏模块未为每个席位提供有效分数", false);
    // 先完成所有结算回调，再发布唯一的终局事件。
    const placements = placementsOf(this.game, this.state, this.seats, scores);
    this.store.append("match_ended", { scores });
    this.finished = true;
    this.turnDeadline = null;
    this.result = {
      matchId: this.id,
      scores,
      placements,
      events: this.store.all(),
      gameEvents: this.gameEvents,
    };
    return this.result;
  }

  /** 网关读取局面时允许规则在独立进程内执行。 */
  async readView(viewer: SeatId | "spectator"): Promise<AgentView> {
    return this.viewFor(viewer);
  }

  /** 组装 AgentView：viewOf 是信息隔离唯一出口 */
  viewFor(viewer: SeatId | "spectator"): AgentView {
    const result = this.result;
    const visible = this.visibleEvents(viewer);
    // 故障时局面可能根本没有初始化，读取终局不能再次调用插件。
    if (result?.events.at(-1)?.type === "match_failed") {
      return {
        protocol: "arena/v0", game: this.game.meta.id, match_id: this.id,
        phase: "failed", round: 0, turn: this.consumeTurn, deadline_ms: null, ms_remaining: null,
        you: { seat: viewer === "spectator" ? -1 : viewer, active: false, submitted: false,
          status: viewer === "spectator" ? "spectator" : "finished" },
        public: { failed: true }, private: {}, legal_actions: [],
        history: visible.slice(-50), history_truncated: visible.length > 50,
        result: { scores: result.scores, winners: winnersOf(result.scores), placements: result.placements },
      };
    }
    return composeAgentView({
      game: this.game,
      state: this.state,
      matchId: this.id,
      viewer,
      visible,
      finished: this.finished,
      deadlineMs: this.turnDeadline,
      youSubmitted: viewer !== "spectator" && this.received.has(viewer),
      ownAction: viewer === "spectator" ? undefined : this.received.get(viewer),
      // 决策令牌：本视图对应的可提交回合（step 内 = 当前步；间隙 = 下一步）
      turn: this.consumeTurn,
      // 相位提交进度（公开相位派生信息的唯一正确数据源）：received 是实时缓冲，
      // 游戏侧 s.votes 等要到批量 apply 才写入——窗口期读它恒为空（r7 P0 教训）
      submittedSeats: [...this.received.keys()],
      result: this.finished && result
        ? {
            scores: result.scores,
            winners: winnersOf(result.scores),
            placements: result.placements,
          }
        : null,
    });
  }

  /** 原始事件（含私有事件，供回放重放使用；对外输出必须走 eventsFor 过滤） */
  rawEvents(): readonly MatchEvent[] {
    return this.store.all();
  }

  /** 订阅新事件（SSE/WS 用），返回取消函数 */
  subscribe(cb: (event: MatchEvent) => void): () => void {
    return this.store.subscribe(cb);
  }

  /** 网关所需只读访问器 */
  isFinished(): boolean {
    return this.finished;
  }

  /**
   * 粗粒度进度（r60）：只给「这局走到哪儿了」一个数，不含任何局面信息。
   * 用途是房间页的桌面陈设（筹码堆、蜡烛、棋盘上的子数）随对局推进而变化；
   * 不暴露局面——turn 本来就是公开视图里的决策令牌。
   */
  get progress(): { turn: number; finished: boolean } {
    return { turn: this.turnSeq, finished: this.finished };
  }

  eventsFor(viewer: SeatId | "spectator", since = -1): MatchEvent[] {
    return this.visibleEvents(viewer).filter((e) => e.seq > since);
  }

  /**
   * 可见事件（含赛中脱敏）：acted.reasoning 是选手推理文本。
   * r47 产品定标：观众与推理作者本人可见（前端默认折叠、自愿展开），
   * 赛中仍不对其他席位公开（防竞技泄露）；终局后对所有视角公开，供复盘解说。
   */
  private visibleEvents(viewer: SeatId | "spectator"): MatchEvent[] {
    const evs = this.store.visibleTo(viewer);
    if (this.finished) return evs;
    return evs.flatMap((e) => {
      const visible = publicEventFor(viewer, e, this.finished);
      return visible ? [visible] : [];
    });
  }

  currentResult(): MatchResult | null {
    return this.result;
  }

  private announcePhase(): void {
    const phase = this.game.phase(this.state);
    const round = this.game.round(this.state);
    const key = `${phase}#${round}`;
    if (key === this.lastPhaseKey) return;
    this.lastPhaseKey = key;
    this.store.append("phase_started", { phase, round });
  }

  protected async step(active: SeatId[]): Promise<void> {
    this.turnSeq += 1;
    this.inStep = true;
    try {
      await this.stepBody(active);
    } finally {
      this.inStep = false;
    }
  }

  private async stepBody(active: SeatId[]): Promise<void> {
    // r48：首步宽限必须同时延长「视图 deadline」与「驱动实际执法窗口」。
    // 旧实现只把 graceMs 加进 turnDeadline，drive 仍按 timeoutMs 竞速——视图承诺的
    // 宽限时间根本不存在，quickstart 的第一回合尤其容易被误判超时。
    const grace = this.firstStep ? this.graceMs : 0;
    this.turnDeadline = Date.now() + this.timeoutMs + grace;
    this.firstStep = false;
    // 相位间隙已提前提交的座位直接入账，不再挂起等待
    const toDrive = active.filter((seat) => !this.received.has(seat));
    // 一席的规则回调失败时，其他席位无需继续等待 HTTP 请求或超时。
    let stop!: () => void;
    const stopped = new Promise<void>(resolve => { stop = resolve; });
    const failStep = () => {
      this.fail("游戏模块运行异常", false);
      stop();
    };
    await Promise.all(toDrive.map(seat => this.drive(seat, grace, stopped, failStep).catch(failStep)));
    if (this.finished) return;
    // A timed-out move is recorded twice. Reuse its pre-application visibility
    // so a stateful hook cannot expose one copy to a different audience.
    const visBatch = new Map<SeatId, MatchEvent["visibility"]>();
    // 超时兜底：未提交者执行游戏默认动作（并校验其合法性——这是游戏模块的契约）
    for (const seat of active) {
      if (!this.received.has(seat)) {
        const action = this.game.timeoutAction(this.state, seat);
        const v = this.game.validate(this.state, seat, action);
        if (!v.ok) {
          this.fail(`游戏模块缺陷：seat ${seat} 的超时默认动作非法`);
          return;
        }
        this.received.set(seat, action);
        this.submittedAt.set(seat, Date.now());
        // r10 dc10-d2：timed_out 也带 submitted_at（=兜底时刻，与配对 acted 的 Δ0 一致）——
        // 文档 §6.1/§6.3 写的是 acted/timed_out 均有，原实现漏了 timed_out（0/6 不带）
        const visibility = this.eventVisibility(seat, action);
        visBatch.set(seat, visibility);
        this.store.append("timed_out", { seat, default_action: action }, visibility, this.submittedAt.get(seat));
      }
    }
    // r27-e 防御纵深：同时相位批次内先手 apply 可能「收齐即结算」推进相位，
    // 后手 acted 的可见性若在循环内逐席位计算会看到新相位——狼人杀曾因此把预言家
    // 的 check 以 all 可见性写库（验人目标全场可见）。批次统一以循环前状态裁定，
    // 与各席位提交时 validate 所见的相位一致（顺序相位单席位批次两者等价）。
    for (const seat of active) {
      if (!visBatch.has(seat)) visBatch.set(seat, this.eventVisibility(seat, this.received.get(seat)!));
    }
    // 确定性：同时相位按座位号顺序应用；游戏模块异常不外抛，转为 match_failed 优雅终局
    for (const seat of [...active].sort((a, b) => a - b)) {
      const action = this.received.get(seat)!;
      const reasoning = this.reasons.get(seat);
      const vis = visBatch.get(seat)!;
      const res = this.game.apply(this.state, seat, action, this.rng);
      this.state = res.state;
      const actedData: Record<string, unknown> = { seat, action };
      if (reasoning) actedData.reasoning = reasoning;
      // submitted_at：该座位实际提交时刻（顶层观测元数据，不进 data/哈希——批量结算的 ts 对全员相同）
      this.store.append("acted", actedData, vis, this.submittedAt.get(seat));
      for (const ev of res.events) {
        this.store.append(ev.type, ev.data ?? {}, ev.visibility ?? "all");
        this.gameEvents.push({ type: ev.type, data: ev.data ?? {} });
      }
    }
    // 回合收尾：清空缓冲。此后状态已推进，新相位的行动者可立即提前提交
    // （trySubmit 按 activeSeats 放行），消除 NOT_YOUR_TURN 窗口；
    // deadline 预置为下一回合时限（step 开始时会重置并附加开局宽限）——
    // 间隙期的视图不再出现 deadline_ms=null 的困惑
    this.received = new Map();
    this.reasons = new Map();
    this.submittedAt = new Map();
    this.turnDeadline =
      this.finished || this.game.isTerminal(this.state) ? null : Date.now() + this.timeoutMs;
  }

  /** acted/timed_out 的脱敏钩子：在动作应用前、以动作发生时的状态调用（相位正确） */
  private eventVisibility(seat: SeatId, action: Action): MatchEvent["visibility"] {
    return this.game.actionVisibility
      ? this.game.actionVisibility(this.state, seat, action)
      : "all";
  }

  /** 只保存本局席位的分数快照，避免插件后续修改或缺失值进入本地排名。 */
  private readScores(): Record<SeatId, number> | undefined {
    const raw = this.game.scores(this.state);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const scores: Record<SeatId, number> = {};
    for (const seat of this.seats) {
      const value = raw[seat];
      if (!Object.hasOwn(raw, seat) || !Number.isFinite(value)) return undefined;
      scores[seat] = value;
    }
    return scores;
  }

  /** 框架兜底：任何内核/游戏模块异常都以 match_failed 优雅终局，绝不留僵尸对局 */
  protected fail(reason: string, readState = true): MatchResult {
    if (this.result) return this.result;
    let scores: Record<SeatId, number> = {};
    let placements: MatchResult["placements"] = [];
    if (readState) {
      try {
        scores = this.readScores() ?? {};
        placements = placementsOf(this.game, this.state, this.seats, scores);
      } catch {
        // 保留可用的结果，不重试已经失败的回调。
      }
    }
    this.store.append("match_failed", { reason });
    this.finished = true;
    this.turnDeadline = null;
    this.result = {
      matchId: this.id,
      scores,
      placements,
      events: this.store.all(),
      gameEvents: this.gameEvents,
    };
    return this.result;
  }

  private async drive(seat: SeatId, graceMs: number, stopped: Promise<void>, failStep: () => void): Promise<void> {
    const driver = this.drivers.get(seat);
    if (!driver || this.finished) return;
    const view = this.viewFor(seat);
    try {
      // submit 也可能由另一个 HTTP 请求调用，异常不会自动回到 run()。
      const action = driver.act(view, (a, o) => {
        try {
          return this.trySubmit(seat, a, o);
        } catch {
          failStep();
          return { ok: false, error: "MATCH_FINISHED", legal_actions: [] };
        }
      });
      await withTimeout(Promise.race([action, stopped]), this.timeoutMs + graceMs);
      if (!this.finished) return;
    } catch {
      // 驱动崩溃或超时：不外抛，交由超时默认动作兜底（容错优先）
    }
    // 同时让驱动丢弃残留挂起态，防止后续 POST 提交进已结算的旧 step。
    try {
      driver.reset?.();
    } catch {
      /* 驱动复位异常同样不影响执法 */
    }
  }

  /**
   * 此刻提交会被哪个 step 消费：step 收集窗口内 = 当前 turnSeq；相位间隙 = 下一步（turnSeq + 1）。
   * r30c：nonce 绑定与视图 turn 令牌都以它为准——原实现用 turnSeq 绑定，间隙期提交会在
   * 下一步才被消费，导致「同一次网络重试」在下一步被判 NONCE_EXPIRED（其实动作已经生效）。
   */
  private get consumeTurn(): number {
    return this.inStep ? this.turnSeq : this.turnSeq + 1;
  }

  protected trySubmit(seat: SeatId, action: Action, opts?: SubmitOptions): SubmitResult {
    if (this.finished) return { ok: false, error: "MATCH_FINISHED", legal_actions: [] };

    // 幂等重试（绑定消费回合）：
    //   同回合同座位同 nonce → 幂等成功（网络重试安全）
    //   跨回合重试 → NONCE_EXPIRED 显式失败——动作早已结算，静默 ok 会吞掉后续回合
    if (opts?.nonce !== undefined) {
      const rec = this.nonceOwners.get(opts.nonce);
      if (rec) {
        if (rec.seat !== seat) {
          return { ok: false, error: "NONCE_REUSED：该 nonce 已被其他座位使用", legal_actions: [] };
        }
        if (rec.turn === this.consumeTurn) return { ok: true };
        return {
          ok: false,
          error: "NONCE_EXPIRED：该 nonce 属于已结束的回合，请基于最新 view 重新决策并换新 nonce",
          legal_actions: this.game.legalActions(this.state, seat),
        };
      }
    }

    // 陈旧视图保护（r30c）：客户端回传 view.turn 时，基于旧视图的提交一律拒掉——否则「第 N 步
    // 的决策」会在第 N+1 步被静默当成一条新决策入账（动作仍合法，但依据已过期，事后看不出来）。
    if (opts?.turn !== undefined && opts.turn !== this.consumeTurn) {
      return {
        ok: false,
        error: `STALE_VIEW：视图已过期（你基于第 ${opts.turn} 步决策，当前可提交的是第 ${this.consumeTurn} 步）——请重新 GET view 再决策`,
        legal_actions: this.game.legalActions(this.state, seat),
      };
    }

    if (!this.game.activeSeats(this.state).includes(seat)) {
      return { ok: false, error: "NOT_YOUR_TURN", legal_actions: [] };
    }
    if (this.received.has(seat)) {
      return { ok: false, error: "NONCE_REUSED：本回合已接受动作（无 nonce 重试）", legal_actions: [] };
    }
    const v = this.game.validate(this.state, seat, action);
    if (!v.ok) {
      return {
        ok: false,
        error: v.error,
        legal_actions: this.game.legalActions(this.state, seat),
      };
    }
    this.received.set(seat, action);
    this.submittedAt.set(seat, Date.now());
    if (opts?.nonce !== undefined) {
      // 绑「消费回合」而非当前 turnSeq：间隙期提交由下一步消费，重试也应在那一步幂等命中
      this.nonceOwners.set(opts.nonce, { seat, turn: this.consumeTurn });
    }
    if (typeof opts?.reasoning === "string" && opts.reasoning.length > 0) {
      this.reasons.set(seat, opts.reasoning.slice(0, 500));
    }
    return { ok: true };
  }
}
