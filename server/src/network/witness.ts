/**
 * 黑白棋公共见证。签发方固定选手顺序，接收方从初始局面重算每一步。
 * 这里只核对规则和结果。节点签名、身份归属、重复记账与争议处理属于外层。
 * 更改开局、落子或终局规则时要保留此版本的重放逻辑并发布新版本。
 */
import type { MatchResult } from "../arena/match.ts";
import { createOthello } from "../games/othello.ts";
import type { Action } from "../protocol.ts";

export const OTHELLO_RULES = "othello/v1";

export interface OthelloWitness {
  rules: typeof OTHELLO_RULES;
  match_id: string;
  room_id: string;
  /** 开局时的公钥，依次为黑、白。 */
  players: [string, string];
  /** null 表示无合法落点时的虚着。 */
  moves: { seat: 1 | 2; cell: number | null }[];
  scores: Record<number, number>;
  winner: 1 | 2 | null;
}

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error("Invalid Othello witness: " + reason);
}

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}

function player(value: unknown): value is string {
  // Ed25519 SPKI 的定长前缀和规范 base64url 编码，避免同一把钥匙有多种拼法。
  return typeof value === "string" && /^MCowBQYDK2VwAyEA[A-Za-z0-9_-]{43}$/.test(value)
    && Buffer.from(value, "base64url").toString("base64url") === value;
}

function winner(scores: Record<number, number>): 1 | 2 | null {
  return scores[1] === 1 ? 1 : scores[2] === 1 ? 2 : null;
}

/** 对收到的 JSON 严格校验，返回重新组装的公开字段。 */
export function verifyWitness(value: unknown): OthelloWitness {
  check(exact(value, ["rules", "match_id", "room_id", "players", "moves", "scores", "winner"]), "schema");
  const { rules, match_id, room_id, players, moves, scores } = value;
  check(rules === OTHELLO_RULES, "rules");
  check(typeof match_id === "string" && /^m_[A-Za-z0-9_-]{1,96}$/.test(match_id), "match_id");
  check(typeof room_id === "string" && /^r_[A-Za-z0-9_-]{1,96}$/.test(room_id), "room_id");
  check(Array.isArray(players) && players.length === 2 && player(players[0]) && player(players[1])
    && players[0] !== players[1], "players");
  // 初始 4 子，至多 60 次落子；连续两次虚着即终局。
  check(Array.isArray(moves) && moves.length > 0 && moves.length <= 120, "move count");
  const game = createOthello();
  const noRandom = (): never => { throw new Error("othello/v1 cannot use randomness"); };
  let state = game.init([1, 2], noRandom);
  const checked: OthelloWitness["moves"] = [];
  for (const move of moves) {
    check(exact(move, ["seat", "cell"]), "move fields");
    const { seat, cell } = move;
    check((seat === 1 || seat === 2) && (cell === null || typeof cell === "number"), "move type");
    const action = cell === null ? { type: "pass" } : { type: "place", cell };
    // replayEvents 对本地已校验事件直接 apply，远端证据必须先检验轮次、终局及落点。
    check(game.validate(state, seat, action).ok, "illegal move at " + checked.length);
    state = game.apply(state, seat, action, noRandom).state;
    checked.push({ seat, cell });
  }
  check(game.isTerminal(state), "incomplete game");
  const computed = game.scores(state);
  check(exact(scores, ["1", "2"]) && scores[1] === computed[1] && scores[2] === computed[2], "scores");
  check(value.winner === winner(computed), "winner");
  return {
    rules, match_id, room_id, players: [players[0], players[1]],
    moves: checked, scores: computed, winner: winner(computed),
  };
}

/** 仅从无补位、无超时、正常结束的公开黑白棋提取白名单字段。 */
export function buildWitness(
  result: Pick<MatchResult, "matchId" | "events" | "scores">,
  roomId: string,
  players: readonly string[],
): OthelloWitness {
  const { events, matchId, scores } = result;
  const start = events[0];
  const end = events.at(-1);
  check(start?.type === "match_started" && start.data.game === "othello", "game");
  const { seats, bot_filled, human_seats } = start.data;
  for (const pair of [seats, human_seats]) {
    check(Array.isArray(pair) && pair.length === 2 && pair[0] === 1 && pair[1] === 2, "seat order");
  }
  check(Array.isArray(bot_filled) && bot_filled.length === 0, "house seats");
  check(end?.type === "match_ended" && exact(end.data.scores, ["1", "2"])
    && end.data.scores[1] === scores[1] && end.data.scores[2] === scores[2], "end");
  const moves = [];
  for (const [i, event] of events.entries()) {
    check(event.seq === i && event.visibility === "all", "event sequence or visibility");
    if (i === 0 || i === events.length - 1) continue;
    if (event.type !== "acted") {
      // timed_out、match_failed 以及未知类型一律排除。
      check(["phase_started", "placed", "passed", "board_full"].includes(event.type), "ineligible event");
      continue;
    }
    // action 由选手提供，除棋格外的扩展属性（含自述、令牌等）一律不复制。
    const action = event.data.action as Action;
    check(action?.type === "pass" || (action?.type === "place" && typeof action.cell === "number"), "action");
    moves.push({ seat: event.data.seat, cell: action.type === "pass" ? null : action.cell });
  }
  return verifyWitness({
    rules: OTHELLO_RULES, match_id: matchId, room_id: roomId,
    players, moves, scores, winner: winner(scores),
  });
}
