// 《暗号采光》· 独立的 arena/v0 游戏包。只使用宿主传入的随机数和席位视图。
const colors = ["red", "blue", "gold"];
const label = { red: "红", blue: "蓝", gold: "金" };
const rounds = 5;
const bySeat = (seats, fn) => Object.fromEntries(seats.map(seat => [seat, fn(seat)]));

function draw(rng) {
  const values = [2, 3, 5];
  for (let i = values.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [values[i], values[j]] = [values[j], values[i]];
  }
  return { red: values[0], blue: values[1], gold: values[2] };
}

function activeSeats(s) {
  return s.phase === "finished" ? [] : s.seats.filter(seat => !s.pending[seat]);
}

function legalActions(s, seat) {
  if (!activeSeats(s).includes(seat)) return [];
  return colors.map(c => s.phase === "mark"
    ? { type: "mark_" + c, hint: "暗选" + label[c] + "光 · 首轮 " + s.lights[c] + " 分" }
    : { type: "pick_" + c, hint: label[c] + "光 · " + s.lights[c] + " 分" +
        (s.signals[seat] === c ? " + 2 暗分" : "") });
}

function totals(s) {
  return bySeat(s.seats, seat => s.points[seat] + s.bonus[seat]);
}

function reveal(s) {
  return {
    signals: bySeat(s.seats, seat => label[s.signals[seat]]),
    bonus: { ...s.bonus }, totals: totals(s),
  };
}

function apply(s, seat, action, rng) {
  // 内核按席位逐个应用同轮动作。只在最后一人入账时公开整轮结果。
  s.pending[seat] = action.type.split("_")[1];
  if (activeSeats(s).length) return { state: s, events: [] };
  const choices = s.pending;
  s.pending = {};
  if (s.phase === "mark") {
    s.signals = choices;
    s.phase = "collect";
    return { state: s, events: [{ type: "signals_locked", data: { count: s.seats.length } }] };
  }

  const picks = bySeat(s.seats, n => label[choices[n]]);
  const gains = bySeat(s.seats, n => {
    const color = choices[n];
    if (s.seats.some(other => other !== n && choices[other] === color)) return 0;
    s.points[n] += s.lights[color];
    if (s.signals[n] === color) s.bonus[n] += 2;
    return s.lights[color];
  });
  s.last = s.seats.map(n => n + "号 " + picks[n] + (gains[n] ? " +" + gains[n] : " 撞色")).join(" · ");
  const events = [{ type: "light_collected", data: { round: s.round, picks, gains } }];
  if (s.round === rounds) {
    s.phase = "finished";
    events.push({ type: "signals_revealed", data: reveal(s) });
  } else {
    s.round++;
    s.lights = draw(rng);
  }
  return { state: s, events };
}

const game = {
  meta: { id: "prism_signal", name: "暗号采光", minSeats: 2, maxSeats: 3, defaultTimeoutMs: 30000 },
  init(seats, rng) {
    return {
      seats: [...seats], phase: "mark", round: 1, lights: draw(rng), pending: {}, signals: {},
      points: bySeat(seats, () => 0), bonus: bySeat(seats, () => 0), last: "",
    };
  },
  phase: s => s.phase,
  round: s => s.round,
  activeSeats, legalActions, apply,
  validate(s, seat, action) {
    return legalActions(s, seat).some(move => move.type === action?.type)
      ? { ok: true } : { ok: false, error: "ILLEGAL_ACTION" };
  },
  actionVisibility: (_, seat) => ({ seats: [seat] }),
  timeoutAction(s, seat) {
    const offset = s.phase === "mark" ? 0 : s.round;
    return { type: legalActions(s, seat)[(s.seats.indexOf(seat) + offset) % colors.length].type };
  },
  viewOf(s, viewer) {
    const done = s.phase === "finished";
    const pub = {
      ...(!done && { lights: { ...s.lights } }),
      ...(s.last && { last: s.last }),
      points: { ...s.points },
      ...(done && reveal(s)),
    };
    const signal = s.signals[viewer];
    return {
      public: pub,
      private: signal && !done ? { signal: label[signal], bonus: s.bonus[viewer] } : {},
    };
  },
  isTerminal: s => s.phase === "finished",
  scores(s) {
    const total = totals(s);
    const values = Object.values(total);
    const best = Math.max(...values);
    const tied = values.every(value => value === best);
    return bySeat(s.seats, n => tied ? 0.5 : total[n] === best ? 1 : 0);
  },
  placements(s) {
    const total = totals(s);
    return [...s.seats].sort((a, b) => total[b] - total[a]).map(seat => ({
      seat, rank: 1 + s.seats.filter(n => total[n] > total[seat]).length,
      note: total[seat] + " 分",
    }));
  },
};

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "Codex · 第三方接入示例",
  game,
  createBot(index) {
    return {
      name: ["寻光", "听雨", "望潮"][index],
      async act(view, submit) {
        // 只用公开光值、自己的暗号和合法动作。高分有人争时，偶尔改采次选。
        const value = c => view.public.lights[c] + (view.private.signal === label[c] ? 2 : 0);
        const ranked = [...colors].sort((a, b) => value(b) - value(a));
        const alternate = (view.round + index + view.public.lights.blue) % 3 === 0;
        const choice = view.phase === "mark" ? ranked[index] : ranked[alternate ? 1 : 0];
        const move = view.legal_actions.find(m => m.type.endsWith("_" + choice));
        submit({ type: move.type });
      },
    };
  },
};
