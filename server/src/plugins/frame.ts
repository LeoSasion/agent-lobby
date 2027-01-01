import type { AgentView, MatchEvent, SeatId, Viewer } from "../protocol.ts";
import type { GameModule } from "../games/types.ts";
import { composeAgentView, publicEventFor, placementsOf, winnersOf } from "../arena/match.ts";
import { replayToState } from "../arena/replay.ts";
import type { Frame } from "./transport.ts";

export function visibleFrame(events: readonly MatchEvent[], upto: number, viewer: Viewer, finished: boolean) {
  return events.flatMap(e => {
    if (e.seq > upto) return [];
    const visible = publicEventFor(viewer, e, finished);
    return visible ? [visible] : [];
  });
}

/** Native and installed replays use the same seat, visibility and phase logic. */
export function buildFrame(game: GameModule<unknown>, frame: Frame): AgentView {
  const { events, upto, viewer, matchId, finished } = frame;
  const { state, terminal } = replayToState(game, events, upto);
  const submitted = new Set<SeatId>();
  let actionRound: unknown;
  for (const e of events) {
    if (e.seq > upto) break;
    if (e.type === "phase_started") actionRound = e.data.round;
    if (e.type === "phase_started" || e.type === "vote_pk") submitted.clear();
    if ((e.type === "acted" || e.type === "timed_out") && Number.isInteger(e.data.seat)) {
      submitted.add(e.data.seat as SeatId);
    }
  }
  // apply 可能已经推进轮次，下一条 phase_started 尚未进入当前复盘帧。
  if (terminal || (actionRound !== undefined && actionRound !== game.round(state))) submitted.clear();
  const scores = terminal ? game.scores(state) : null;
  const seats = (events.find(e => e.type === "match_started")?.data.seats as SeatId[] | undefined) ?? [];
  return composeAgentView({
    game, state, matchId, viewer, visible: visibleFrame(events, upto, viewer, finished),
    finished: terminal, deadlineMs: null, submittedSeats: [...submitted],
    result: scores ? { scores, winners: winnersOf(scores), placements: placementsOf(game, state, seats, scores) } : null,
  });
}
