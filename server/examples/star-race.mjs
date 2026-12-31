// 灯塔星的示例插件，复制此文件即可安装。两位领航员轮流驾驶同一艘船。
// 滑行一格，或脉冲推进三格。脉冲后须滑行一次冷却。恰好抵达终点者胜。
const finish = 11;

function legalActions(state, seat) {
  if (state.winner !== null || state.pilot !== seat) return [];
  const actions = [{ type: "drift", hint: "滑行 1 格，冷却引擎" }];
  if (!state.cooling && state.position + 3 <= finish) {
    actions.push({ type: "pulse", hint: "推进 3 格，下一手只能滑行" });
  }
  return actions;
}

const game = {
  meta: { id: "star_race", name: "星港接力", minSeats: 2, maxSeats: 2, defaultTimeoutMs: 15000 },
  init(seats) {
    return { seats: [...seats], pilot: seats[0], position: 0, cooling: false, moves: 0, winner: null };
  },
  phase: state => state.winner === null ? "flight" : "finished",
  round: state => Math.ceil((state.moves + (state.winner === null ? 1 : 0)) / 2),
  activeSeats: state => state.winner === null ? [state.pilot] : [],
  legalActions,
  validate(state, seat, action) {
    return legalActions(state, seat).some(move => move.type === action?.type)
      ? { ok: true }
      : { ok: false, error: "ILLEGAL_ACTION" };
  },
  apply(state, seat, action) {
    const cooling = action.type === "pulse";
    const position = state.position + (cooling ? 3 : 1);
    const winner = position === finish ? seat : null;
    const pilot = winner === null ? state.seats.find(id => id !== seat) : null;
    return {
      state: { ...state, position, cooling, moves: state.moves + 1, winner, pilot },
      events: [{ type: "ship_moved", data: { seat, position, winner } }],
    };
  },
  viewOf({ position, cooling, pilot, winner }) {
    return { public: { position, finish, cooling, pilot, winner }, private: {} };
  },
  timeoutAction: () => ({ type: "drift" }),
  isTerminal: state => state.winner !== null,
  scores: state => Object.fromEntries(state.seats.map(seat => [seat, seat === state.winner ? 1 : 0])),
};

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "灯塔星 · 晚灯",
  game,
  createBot(index) {
    return {
      name: `领航员-${index + 1}`,
      async act(view, submit) {
        const pulse = view.legal_actions.some(move => move.type === "pulse");
        submit({ type: pulse ? "pulse" : "drift" });
      },
    };
  },
};
