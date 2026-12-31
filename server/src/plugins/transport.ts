import type { Trial, TrialOptions } from "./verify-trial.ts";
import type { AgentView, MatchEvent, Action, SeatId, SubmitOptions, SubmitResult, Viewer } from "../protocol.ts";
import type { GameMeta } from "../games/types.ts";
import type { MatchOptions, MatchResult } from "../arena/match.ts";
import type { GamePlugin } from "./types.ts";

export type Package = { id: string; source: string };
export type Descriptor = Omit<GamePlugin, "game" | "createBot"> & { meta: GameMeta; bots?: string[] };
export type Seat = { seat: SeatId; name: string; bot?: number; webhook: boolean };
export type Frame = { events: readonly MatchEvent[]; upto: number; viewer: Viewer; matchId: string; finished: boolean };
export type Job = Package & (
  | { kind: "inspect" }
  | { kind: "verify"; descriptor: Descriptor; trial: TrialOptions }
  | { kind: "replay"; descriptor: Descriptor; frame: Frame }
  | { kind: "run"; descriptor: Descriptor; seats: Seat[]; options: Omit<MatchOptions, "game" | "drivers"> }
);
export type Command =
  | { kind: "view"; viewer: Viewer }
  | { kind: "submit"; seat: number; action: Action; options: SubmitOptions }
  | { kind: "pass"; seat: number; turn: number };
export type Request = Command & { requestId: number };
export type Final = {
  terminal: MatchEvent;
  scores: MatchResult["scores"];
  placements: MatchResult["placements"];
  views: Record<string, AgentView>;
  turn: number;
};
export type Output =
  | { kind: "inspected"; descriptor: Descriptor }
  | { kind: "verified"; report: Trial }
  | { kind: "replayed"; view: AgentView }
  | { kind: "done"; result: Final };
export type Update =
  | { kind: "ready" }
  | { kind: "progress"; turn: number }
  | { kind: "event"; event: MatchEvent; turn: number }
  | { kind: "webhook"; view: AgentView }
  | { kind: "reply"; requestId: number; value: AgentView | SubmitResult };
export type Message = Output | Update | { kind: "heartbeat" } | { kind: "failed"; detail?: string };

export const eventLimit = 4096;
export const logBytes = 2 * 1024 * 1024;
export const maxMessageBytes = 4 * 1024 * 1024;
