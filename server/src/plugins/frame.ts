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
  let anchor = -1;
  for (const e of events) {
    if (e.seq > upto) break;
    if (e.type === "phase_started" || e.type === "vote_pk") anchor = e.seq;
  }
  // After settlement, Match clears its submission buffer before final views.
  const submittedSeats = terminal ? [] : events
    .filter(e => e.seq > anchor && e.seq <= upto && (e.type === "acted" || e.type === "timed_out"))
    .map(e => e.data.seat as number).filter(Number.isInteger);
  const scores = terminal ? game.scores(state) : null;
  const seats = (events.find(e => e.type === "match_started")?.data.seats as SeatId[] | undefined) ?? [];
  return composeAgentView({
    game, state, matchId, viewer, visible: visibleFrame(events, upto, viewer, finished),
    finished: terminal, deadlineMs: null, submittedSeats: [...new Set(submittedSeats)],
    result: scores ? { scores, winners: winnersOf(scores), placements: placementsOf(game, state, seats, scores) } : null,
  });
}
