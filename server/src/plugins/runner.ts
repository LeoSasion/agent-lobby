/** Trusted child entry point. The source is evaluated only by the guest engine. */
import { Match } from "../arena/match.ts";
import type { SeatDriver } from "../arena/match.ts";
import type { AgentView, MatchEvent, SeatId } from "../protocol.ts";
import { validatePlugin } from "./contract.ts";
import { buildFrame } from "./frame.ts";
import { openSandbox } from "./sandbox.ts";
import { eventLimit, logBytes, maxMessageBytes } from "./transport.ts";
import type { Descriptor, Job, Message, Request } from "./transport.ts";
import type { GamePlugin } from "./types.ts";

function abort(): never { process.exit(1); }
function send(message: Message): void {
  try {
    if (!process.connected || Buffer.byteLength(JSON.stringify(message)) > maxMessageBytes) abort();
    process.send!(message, (err: Error | null) => { if (err) abort(); });
  } catch { abort(); }
}

function describe(plugin: GamePlugin): Descriptor {
  const { author, version, apiVersion, factions, minPhaseMs, game: { meta } } = plugin;
  const { id, name, minSeats, maxSeats, defaultTimeoutMs } = meta;
  return {
    author, version, apiVersion, minPhaseMs,
    factions: factions && { role: factions.role, label: factions.label, headlines: factions.headlines },
    meta: { id, name, minSeats, maxSeats, defaultTimeoutMs },
  };
}

class ExternalSeat implements SeatDriver {
  name: string;
  private webhook: boolean;
  private pending?: { turn: number; resolve: () => void };

  constructor(name: string, webhook: boolean) {
    this.name = name;
    this.webhook = webhook;
  }

  act(view: AgentView): Promise<void> {
    return new Promise<void>(resolve => {
      this.pending = { turn: view.turn!, resolve };
      if (this.webhook) send({ kind: "webhook", view });
    });
  }

  finish(turn?: number): void {
    if (turn !== undefined && this.pending?.turn !== turn) return;
    this.pending?.resolve();
    this.reset();
  }

  reset(): void { this.pending = undefined; }
}

class ChildMatch extends Match {
  protected override async step(active: SeatId[]): Promise<void> {
    send({ kind: "progress", turn: this.progress.turn + 1 });
    await super.step(active);
  }

  handle(request: Request, seats: Map<SeatId, ExternalSeat>): void {
    const { requestId } = request;
    if (request.kind === "view") {
      send({ kind: "reply", requestId, value: this.viewFor(request.viewer) });
      return;
    }
    const driver = seats.get(request.seat);
    if (!driver) abort();
    if (request.kind === "pass") {
      driver.finish(request.turn);
      return;
    }
    // The same turn/nonce validation handles active steps and early moves in the phase gap.
    const value = this.trySubmit(request.seat, request.action, request.options);
    send({ kind: "reply", requestId, value });
    if (value.ok) driver.finish();
  }
}

async function run(plugin: GamePlugin, job: Extract<Job, { kind: "run" }>): Promise<void> {
  const external = new Map<SeatId, ExternalSeat>();
  const drivers = new Map<SeatId, SeatDriver>();
  for (const { seat, name, bot, webhook } of job.seats) {
    if (bot !== undefined) {
      const driver = plugin.createBot!(bot);
      if (driver.name !== name || typeof driver.act !== "function") abort();
      drivers.set(seat, driver);
    } else {
      const driver = new ExternalSeat(name, webhook);
      drivers.set(seat, driver);
      external.set(seat, driver);
    }
  }
  const match = new ChildMatch({ ...job.options, game: plugin.game, drivers });
  let bytes = 0;
  match.subscribe((event: MatchEvent) => {
    bytes += Buffer.byteLength(JSON.stringify(event));
    if (bytes > logBytes || event.seq >= eventLimit) abort();
    // Publish the terminal event only after all final views have succeeded.
    if (event.type !== "match_ended" && event.type !== "match_failed") {
      send({ kind: "event", event, turn: match.progress.turn });
    }
  });
  process.on("message", (request: Request) => match.handle(request, external));
  const result = match.run();
  send({ kind: "ready" });
  const { events, scores, placements } = await result;
  const terminal = events.at(-1)!;
  const views: Record<string, AgentView> = {};
  let total = 0;
  if (terminal.type === "match_ended") {
    for (const viewer of [...external.keys(), "spectator" as const]) {
      const view = match.viewFor(viewer);
      view.history = [];
      total += Buffer.byteLength(JSON.stringify(view));
      if (total > logBytes) abort();
      views[viewer] = view;
    }
  }
  send({ kind: "done", result: { terminal, scores, placements, views, turn: match.progress.turn } });
}

async function execute(job: Job): Promise<void> {
  const plugin = await openSandbox(job.source);
  try {
    validatePlugin(plugin, job.id);
  } catch (error) {
    const detail = error instanceof Error && error.message.startsWith("Game catalog: ") ? error.message : undefined;
    send({ kind: "failed", detail });
    return;
  }
  const descriptor = describe(plugin);
  if (job.kind === "inspect") {
    if (plugin.createBot) {
      descriptor.bots = Array.from({ length: descriptor.meta.maxSeats }, (_, i) => {
        const bot = plugin.createBot!(i);
        if (typeof bot.name !== "string" || !bot.name.trim() || bot.name.length > 128 || typeof bot.act !== "function") abort();
        return bot.name;
      });
    }
    send({ kind: "inspected", descriptor });
    return;
  }
  const { bots, ...expected } = job.descriptor;
  if (JSON.stringify(expected) !== JSON.stringify(descriptor) || !!bots !== !!plugin.createBot) abort();
  if (job.kind === "verify") {
    const { verifyTrial } = await import("./verify-trial.ts");
    const report = await verifyTrial(plugin, job.source, job.trial);
    send({ kind: "verified", report });
    return;
  }
  if (job.kind === "replay") {
    send({ kind: "replayed", view: buildFrame(plugin.game, job.frame) });
    return;
  }
  await run(plugin, job);
}

process.on("disconnect", () => process.exit(0));
setInterval(() => send({ kind: "heartbeat" }), 500).unref();
process.once("message", (job: Job) => {
  send({ kind: "heartbeat" });
  execute(job).catch(() => send({ kind: "failed" }));
});
