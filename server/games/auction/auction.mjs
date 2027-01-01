// 拍卖行 · 首价密封竞价。收齐后一起公开出价与估值，只有得标者付款。
const lots = ["青花瓷瓶", "旧银怀表", "绝版邮票", "古董打字机", "手绘屏风", "老式留声机"];
const startBalance = 100;
const range = { min: 10, max: 100 };

function estimatesFor(seats, rng) {
  const estimates = {};
  for (const seat of seats) estimates[seat] = range.min + Math.floor(rng() * (range.max - range.min + 1));
  // 保留原规则的整桌同值修正，不额外消耗随机数。
  if (new Set(Object.values(estimates)).size === 1) {
    const last = seats.at(-1);
    estimates[last] += estimates[last] === range.max ? -1 : 1;
  }
  return estimates;
}

function opening(s) {
  return { type: "round_started", data: { round: s.round, total_rounds: lots.length, lot: lots[s.round - 1] } };
}

function canBid(s, seat) {
  return s.phase === "bidding" && s.balance[seat] > 0 && !s.pending.has(seat);
}

function settle(s, rng) {
  const events = [];
  for (;;) {
    const bids = {};
    let winner = null, price = 0;
    for (const seat of s.seats) {
      const bid = bids[seat] = s.pending.get(seat) ?? 0;
      if (bid > price || (bid === price && bid > 0 && seat < winner)) {
        winner = seat;
        price = bid;
      }
    }
    if (winner !== null) {
      s.balance[winner] -= price;
      s.net[winner] += s.estimates[winner] - price;
    }
    const record = {
      round: s.round, lot: lots[s.round - 1], bids, estimates: s.estimates,
      winner, price, net: { ...s.net }, balance: { ...s.balance },
    };
    s.history.push(record);
    s.pending.clear();
    const final = s.round === lots.length;
    events.push({ type: "round_resolved", data: { ...record, is_final: final, sold: winner !== null } });
    if (final) {
      s.phase = "finished";
      const best = Math.max(...Object.values(s.net));
      const leaders = s.seats.filter(seat => s.net[seat] === best);
      events.push({ type: "game_won", data: {
        winner: best > 0 && leaders.length === 1 ? leaders[0] : "draw",
        net: record.net, balance: record.balance,
        reason: best > 0 ? "累计净收益最高" : "无人盈利（全桌净收益 ≤ 0）",
      } });
      break;
    }
    s.round++;
    s.estimates = estimatesFor(s.seats, rng);
    events.push(opening(s));
    // 零余额只能放弃。全桌都没钱时依次记录剩余流拍，避免等待空回合。
    if (s.seats.some(seat => s.balance[seat] > 0)) break;
  }
  return events;
}

const game = {
  meta: { id: "auction", name: "拍卖行·密封竞价", minSeats: 2, maxSeats: 6, defaultTimeoutMs: 30_000 },
  init(seats, rng) {
    if (seats.length < 2 || seats.length > 6) throw new Error("auction 需要 2–6 席");
    return {
      seats: [...seats], round: 1, phase: "bidding", estimates: estimatesFor(seats, rng),
      balance: Object.fromEntries(seats.map(seat => [seat, startBalance])),
      net: Object.fromEntries(seats.map(seat => [seat, 0])),
      pending: new Map(), history: [],
    };
  },
  initialEvents: s => [opening(s)],
  phase: s => s.phase,
  round: s => s.round,
  activeSeats: s => s.seats.filter(seat => canBid(s, seat)),
  legalActions(s, seat) {
    if (!canBid(s, seat)) return [];
    const cap = s.balance[seat];
    return [
      { type: "bid", schema: { amount: `int 0-${cap}` },
        hint: `出价 0–${cap}（不得超过余额）。最高价得标并支付自己的出价，同价时座位号小者优先` },
      { type: "pass", hint: "放弃本件（等价出价 0）" },
    ];
  },
  validate(s, seat, action) {
    if (s.phase === "finished") return { ok: false, error: "MATCH_FINISHED" };
    if (s.pending.has(seat)) return { ok: false, error: "DUPLICATE_ACTION：本件已出价" };
    if (!canBid(s, seat)) return { ok: false, error: "NOT_YOUR_TURN" };
    if (action.type === "pass") return { ok: true };
    if (action.type !== "bid") return { ok: false, error: "ILLEGAL_ACTION：仅可 bid 或 pass" };
    const amount = action.amount;
    if (!Number.isInteger(amount)) return { ok: false, error: "ILLEGAL_ACTION：amount 须为整数" };
    if (amount < 0) return { ok: false, error: "ILLEGAL_ACTION：amount 不得为负" };
    if (amount > s.balance[seat]) return { ok: false, error: `ILLEGAL_ACTION：amount 超过余额（${s.balance[seat]}）` };
    return { ok: true };
  },
  timeoutAction: () => ({ type: "pass" }),
  actionVisibility: (_, seat) => ({ seats: [seat] }),
  apply(s, seat, action, rng) {
    s.pending.set(seat, action.type === "pass" ? 0 : action.amount);
    const waiting = s.seats.some(t => canBid(s, t));
    return { state: s, events: waiting ? [] : settle(s, rng) };
  },
  viewOf(s, viewer, ctx) {
    const live = s.phase === "bidding";
    const own = ctx?.ownAction;
    const bid = own?.type === "pass" ? 0 : own?.amount ?? s.pending.get(viewer) ?? null;
    return {
      public: {
        round: s.round, total_rounds: lots.length, phase: s.phase, lot: lots[s.round - 1],
        seats: s.seats, net: { ...s.net }, balance: { ...s.balance }, history: s.history,
        estimate_range: range,
        submitted_seats: live ? [...(ctx?.submittedSeats ?? s.pending.keys())].sort((a, b) => a - b) : [],
      },
      private: s.seats.includes(viewer) ? {
        my_estimate: live ? s.estimates[viewer] : null, my_bid_this_round: live ? bid : null,
        my_net: s.net[viewer], my_balance: s.balance[viewer],
      } : {},
    };
  },
  isTerminal: s => s.phase === "finished",
  seatAlive: () => true,
  scores(s) {
    const best = Math.max(...Object.values(s.net));
    return Object.fromEntries(s.seats.map(seat => [seat, best > 0 && s.net[seat] === best ? 1 : 0]));
  },
  placements(s) {
    const order = [...s.seats].sort((a, b) => s.net[b] - s.net[a] || a - b);
    let rank = 1;
    return order.map((seat, i) => {
      if (i && s.net[seat] !== s.net[order[i - 1]]) rank = i + 1;
      return { seat, rank, note: `net=${s.net[seat]} · balance=${s.balance[seat]}` };
    });
  },
};

const styles = [["谨慎", 0.5], ["均衡", 0.75], ["激进", 0.92], ["极限", 1], ["收敛", 0.65], ["试探", 0.85]];
function createBot(index) {
  const [style, ratio] = styles[index % styles.length];
  return {
    name: `house-auction-${index + 1}·${style}`,
    async act(view, submit) {
      const { my_balance, my_estimate } = view.private;
      const amount = Math.min(my_balance, Math.floor(my_estimate * ratio));
      submit(amount > 0 ? { type: "bid", amount } : { type: "pass" });
    },
  };
}

export default { apiVersion: 1, version: "1.0.0", author: "agent-lobby", game, createBot };
