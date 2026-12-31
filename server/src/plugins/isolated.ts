import type { Trial, TrialOptions } from "./verify-trial.ts";
import { Match } from "../arena/match.ts";
import type { MatchOptions, MatchResult, SeatDriver } from "../arena/match.ts";
import type { GameModule } from "../games/types.ts";
import { WebhookSeatDriver } from "../gateway/webhook.ts";
import type { Action, AgentView, SubmitOptions, SubmitResult, Viewer } from "../protocol.ts";
import { coreEvents, required } from "./contract.ts";
import { checkAction, decode } from "./sandbox-values.ts";
import { buildFrame } from "./frame.ts";
import { BusyError, hasRoom, startJob } from "./process.ts";
import type { Command, Descriptor, Final, Frame, Package, Seat, Update } from "./transport.ts";
import type { GamePlugin } from "./types.ts";

type Installed = Package & { descriptor: Descriptor };
const packages = new WeakMap<GameModule<unknown>, Installed>();
const botIndexes = new WeakMap<SeatDriver, number>();
function unavailable(): never { throw new Error("Installed rules require an isolated match"); }

/** Keep only immutable source and data in the gateway. Even metadata lookup runs in a child. */
export async function inspectPackage(pkg: Package): Promise<GamePlugin> {
  try {
    const output = await startJob({ kind: "inspect", ...pkg }).promise;
    if (output.kind !== "inspected") unavailable();
    const { meta, bots, ...description } = output.descriptor;
    const game = { meta, ...Object.fromEntries(required.map(key => [key, unavailable])) } as GameModule<unknown>;
    packages.set(game, { ...pkg, descriptor: output.descriptor });
    return {
      ...description, game,
      createBot: bots ? index => {
        const name = bots[index];
        if (!name) unavailable();
        const driver = { name, act: unavailable };
        botIndexes.set(driver, index);
        return driver;
      } : undefined,
    };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Game catalog: ")) throw error;
    throw new Error("Game catalog: cannot load " + pkg.id + " as a standalone .mjs in the game worker");
  }
}

export function createIsolatedMatch(opts: MatchOptions): IsolatedMatch | undefined {
  const pkg = packages.get(opts.game);
  return pkg && new IsolatedMatch(pkg, opts);
}

export function canStartGame(game: GameModule<unknown>): boolean {
  return !packages.has(game) || hasRoom(game.meta.id);
}

export function isInstalled(game: GameModule<unknown>): boolean { return packages.has(game); }

export async function runTrial(game: GameModule<unknown>, trial: TrialOptions): Promise<Trial> {
  const pkg = packages.get(game);
  if (!pkg || !Number.isSafeInteger(trial.seats) || trial.seats < game.meta.minSeats || trial.seats > game.meta.maxSeats ||
      !Number.isSafeInteger(trial.seed) || trial.seed < 0 || trial.seed > 0xffffffff) {
    throw new Error("Invalid verification options");
  }
  const output = await startJob({ ...pkg, kind: "verify", trial }).promise;
  if (output.kind !== "verified") unavailable();
  return output.report;
}

export async function replayFrame(game: GameModule<unknown>, frame: Frame, signal?: AbortSignal): Promise<AgentView> {
  signal?.throwIfAborted();
  const pkg = packages.get(game);
  if (!pkg) return buildFrame(game, frame);
  const job = startJob({ ...pkg, kind: "replay", frame });
  signal?.addEventListener("abort", job.stop, { once: true });
  try {
    const output = await job.promise;
    if (output.kind !== "replayed") unavailable();
    return output.view;
  } finally {
    signal?.removeEventListener("abort", job.stop);
  }
}

/** Mirror only trusted arena events. Host tokens, webhooks and persistence stay in the gateway. */
export class IsolatedMatch extends Match {
  private pkg: Installed;
  private opts: MatchOptions;
  private worker?: ReturnType<typeof startJob>;
  private nextId = 0;
  private resolveReady!: () => void;
  private ready = new Promise<void>(resolve => { this.resolveReady = resolve; });
  private pending = new Map<number, (value?: AgentView | SubmitResult) => void>();
  private views: Record<string, AgentView> = {};

  constructor(pkg: Installed, opts: MatchOptions) {
    super(opts);
    this.pkg = pkg;
    this.opts = opts;
  }

  override async run(): Promise<MatchResult> {
    if (this.worker || this.result) throw new Error("match already run");
    try {
      const { drivers, seed, graceMs, minPhaseMs, botSeats, timeoutMs } = this.opts;
      const seats: Seat[] = this.seats.map(seat => {
        const driver = drivers.get(seat)!;
        return { seat, name: driver.name, bot: botIndexes.get(driver), webhook: driver instanceof WebhookSeatDriver };
      });
      this.worker = startJob({
        ...this.pkg, kind: "run", seats, options: { id: this.id, seed, timeoutMs, graceMs, minPhaseMs, botSeats },
      }, message => this.update(message));
      const output = await this.worker.promise;
      if (output.kind !== "done") unavailable();
      return this.complete(output.result);
    } catch (error) {
      return this.fail(error instanceof BusyError ? "游戏运行进程已满" : "游戏模块运行异常", false);
    } finally {
      this.worker = undefined;
      for (const driver of this.opts.drivers.values()) {
        if (driver instanceof WebhookSeatDriver) driver.reset?.();
      }
      this.resolveReady();
      for (const resolve of this.pending.values()) resolve();
      this.pending.clear();
    }
  }

  private complete(final: Final): MatchResult {
    const { terminal, views, turn, scores, placements } = final;
    this.turnSeq = turn;
    if (terminal.type !== "match_ended") return this.fail("游戏模块运行异常", false);
    this.views = views;
    this.store.record(terminal);
    this.finished = true;
    const events = this.store.all();
    const gameEvents = events.filter(e => !coreEvents.has(e.type)).map(({ type, data }) => ({ type, data }));
    return this.result = { matchId: this.id, scores, placements, events, gameEvents };
  }

  private update(message: Update): void {
    switch (message.kind) {
      case "event":
        this.turnSeq = message.turn;
        this.store.record(message.event);
        break;
      case "progress": this.turnSeq = message.turn; break;
      case "ready": this.resolveReady(); break;
      case "reply":
        this.pending.get(message.requestId)?.(message.value);
        this.pending.delete(message.requestId);
        break;
      case "webhook": {
        const { view } = message;
        const seat = view.you.seat;
        const driver = this.opts.drivers.get(seat);
        if (!(driver instanceof WebhookSeatDriver)) unavailable();
        void driver.act(view, (action, opts) => this.submit(seat, action, { turn: view.turn, ...opts }))
          .catch(() => {})
          .finally(() => this.worker?.send({ kind: "pass", seat, turn: view.turn!, requestId: 0 }));
      }
    }
  }

  private async request(command: Command) {
    await this.ready;
    if (!this.worker) return;
    if (this.pending.size >= 64) throw new BusyError();
    const requestId = ++this.nextId;
    return new Promise<AgentView | SubmitResult | undefined>(resolve => {
      this.pending.set(requestId, resolve);
      this.worker!.send({ ...command, requestId });
    });
  }

  async submit(seat: number, action: Action, options: SubmitOptions): Promise<SubmitResult> {
    // A malformed user action must be rejected before it can trip a VM transfer limit.
    try {
      const json = JSON.stringify(action);
      if (Buffer.byteLength(json) > 128 * 1024) {
        return { ok: false, error: "ACTION_TOO_LARGE", legal_actions: [] };
      }
      checkAction(decode(json));
    } catch {
      return { ok: false, error: "INVALID_ACTION", legal_actions: [] };
    }
    const value = await this.request({ kind: "submit", seat, action, options });
    return value && "ok" in value ? value : { ok: false, error: "MATCH_FINISHED", legal_actions: [] };
  }

  override async readView(viewer: Viewer): Promise<AgentView> {
    const value = await this.request({ kind: "view", viewer });
    return value && "protocol" in value ? value : this.viewFor(viewer);
  }

  override viewFor(viewer: Viewer): AgentView {
    if (this.result?.events.at(-1)?.type === "match_failed") return super.viewFor(viewer);
    const view = this.views[viewer];
    if (!view) throw new Error("Use readView() for an active isolated match");
    const history = this.eventsFor(viewer);
    return { ...view, history: history.slice(-50), history_truncated: history.length > 50 };
  }

  async stop(): Promise<void> {
    const worker = this.worker;
    if (!worker) return;
    worker.stop();
    // run() handles failure. The slot is released only when the child actually exits.
    await worker.promise.catch(() => {});
  }
}
