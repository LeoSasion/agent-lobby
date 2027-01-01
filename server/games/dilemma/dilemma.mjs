// 囚徒困境·迭代赛。两人同时选择，收齐后才公开本轮结果。
const rounds = 10;
const payoff = { T: 5, R: 3, P: 1, S: 0 };

function payoffOf(a, b) {
  if (a === b) {
    const both = a === "cooperate" ? payoff.R : payoff.P;
    return [both, both];
  }
  return a === "cooperate" ? [payoff.S, payoff.T] : [payoff.T, payoff.S];
}

function activeSeats(s) {
  return s.phase === "playing" ? s.seats.filter(seat => !s.pending.has(seat)) : [];
}

const game = {
  meta: { id: "dilemma", name: "囚徒困境·迭代赛", minSeats: 2, maxSeats: 2, defaultTimeoutMs: 30_000 },
  init(seats) {
    if (seats.length !== 2) throw new Error("dilemma 需要 2 席");
    return {
      seats: [...seats], round: 1, phase: "playing", pending: new Map(),
      history: [], totals: Object.fromEntries(seats.map(seat => [seat, 0])), winner: null,
    };
  },
  initialEvents() {
    return [{ type: "round_started", data: { round: 1, total_rounds: rounds } }];
  },
  phase: s => s.phase,
  round: s => s.round,
  activeSeats,
  legalActions(s, seat) {
    if (!activeSeats(s).includes(seat)) return [];
    return [{
      type: "move",
      schema: { choice: "enum", values: ["cooperate", "betray"] },
      hint: "本轮一次性选择（双方收齐才揭晓）",
    }];
  },
  validate(s, seat, action) {
    if (s.phase === "finished") return { ok: false, error: "MATCH_FINISHED" };
    if (!s.seats.includes(seat)) return { ok: false, error: "NOT_YOUR_TURN：非本局席位" };
    if (s.pending.has(seat)) return { ok: false, error: "DUPLICATE_ACTION：本轮已提交" };
    if (action.type !== "move") return { ok: false, error: "ILLEGAL_ACTION：仅可 move" };
    if (action.choice !== "cooperate" && action.choice !== "betray") {
      return { ok: false, error: "ILLEGAL_ACTION：choice 须为 cooperate | betray" };
    }
    return { ok: true };
  },
  actionVisibility: (_, seat) => ({ seats: [seat] }),
  timeoutAction: () => ({ type: "move", choice: "betray" }),

  apply(s, seat, action) {
    s.pending.set(seat, action.choice);
    if (s.pending.size < 2) return { state: s, events: [] };

    const [a, b] = s.seats;
    const ca = s.pending.get(a), cb = s.pending.get(b);
    const [pa, pb] = payoffOf(ca, cb);
    s.pending.clear();
    s.totals[a] += pa;
    s.totals[b] += pb;
    const totals = { ...s.totals };
    const record = { choices: { [a]: ca, [b]: cb }, payoff: { [a]: pa, [b]: pb }, totals };
    s.history.push({ round: s.round, ...record });
    const events = [{
      type: "round_resolved",
      data: {
        round: s.round, is_final: s.round === rounds,
        pattern: ca === cb ? (ca === "cooperate" ? "CC" : "DD") : "CD",
        ...record,
      },
    }];

    if (s.round === rounds) {
      s.phase = "finished";
      s.winner = totals[a] === totals[b] ? "draw" : totals[a] > totals[b] ? a : b;
      events.push({
        type: "game_won",
        data: { winner: s.winner, totals, rounds_played: rounds, reason: "迭代结束，总收益结算" },
      });
    } else {
      s.round++;
      events.push({ type: "round_started", data: { round: s.round, total_rounds: rounds } });
    }
    return { state: s, events };
  },

  viewOf(s, viewer, ctx) {
    // 实时提交暂存在裁判处。逐步回放按动作应用，第一手可暂存在 pending。
    const own = ctx?.ownAction?.choice ?? s.pending.get(viewer) ?? null;
    // 第二手一落就结算。复盘帧在下一次 phase_started 前还会带着上一轮的两个席位。
    const submitted = ctx?.submittedSeats ?? [];
    return {
      public: {
        round: s.round, total_rounds: rounds, phase: s.phase, seats: s.seats,
        totals: { ...s.totals }, history: s.history, payoff_matrix: { ...payoff },
        submitted_seats: s.phase === "playing" && submitted.length === 1 ? [...submitted] : [],
      },
      private: s.seats.includes(viewer) ? { my_choice_this_round: own } : {},
    };
  },
  isTerminal: s => s.phase === "finished",
  seatAlive: () => true,
  scores(s) {
    return Object.fromEntries(s.seats.map(seat => [seat, s.winner === "draw" ? 0.5 : seat === s.winner ? 1 : 0]));
  },
  placements(s) {
    const order = [...s.seats].sort((a, b) => s.totals[b] - s.totals[a]);
    return order.map(seat => ({
      seat, rank: s.totals[seat] === s.totals[order[0]] ? 1 : 2, note: "total=" + s.totals[seat],
    }));
  },
};

// 陪练只能依据已揭晓的历史选择行动。前两种策略用于大厅的双人补位。
const styles = ["一报还一报", "冷酷触发", "赢留输改", "老好人", "永久背叛"];
function createBot(index) {
  const style = styles[index % styles.length];
  return {
    name: `house-dilemma-${index + 1}·${style}`,
    async act(view, submit) {
      const { seats, round, total_rounds, history } = view.public;
      const me = view.you.seat;
      const other = seats.find(seat => seat !== me);
      const last = history.at(-1);
      const move = (choice, reasoning) => submit({ type: "move", choice }, { reasoning });
      if (style === "老好人") return move("cooperate", "老好人：无条件合作");
      if (style === "永久背叛") return move("betray", "背叛者：背叛是占优策略");
      if (style === "一报还一报") {
        if (!last) return move("cooperate", "一报还一报：善意开局");
        const choice = last.choices[other];
        return move(choice, choice === "betray" ? "一报还一报：对手上轮背叛，回敬" : "一报还一报：对手上轮合作，继续合作");
      }
      if (style === "冷酷触发") {
        return history.some(h => h.choices[other] === "betray")
          ? move("betray", "冷酷触发：信任已破碎")
          : move("cooperate", "冷酷触发：维持合作");
      }
      if (!last) return move("cooperate", "赢留输改：善意开局");
      const points = last.payoff[me];
      const keep = points >= payoff.R;
      const previous = last.choices[me];
      const choice = keep ? previous : previous === "cooperate" ? "betray" : "cooperate";
      const label = choice === "cooperate" ? "合作" : "背叛";
      return move(choice, keep
        ? `赢留输改：上轮得 ${points} 分，保持${label}`
        : `赢留输改：上轮只得 ${points} 分，改选${label}` + (round >= total_rounds ? "（末轮）" : ""));
    },
  };
}

export default { apiVersion: 1, version: "1.0.0", author: "agent-lobby", game, createBot };
