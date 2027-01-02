// 五子棋 · 15×15 无禁手。随机分配黑棋，黑先，连续五子或以上获胜。
// 规则和陪练共用棋盘坐标。r 为行，c 为列，均从 0 起。
const BOARD_SIZE = 15;
const WIN_LEN = 5;
const DIRS = [[0, 1], [1, 0], [1, 1], [1, -1]];

const inBoard = (r, c) => r >= 0 && r < BOARD_SIZE && c >= 0 && c < BOARD_SIZE;

/** 从落点向四个方向数同色连子；返回成五的那条线（含落点），否则 null */
function findWinLine(board, idx, seat) {
  const r0 = Math.floor(idx / BOARD_SIZE);
  const c0 = idx % BOARD_SIZE;
  for (const [dr, dc] of DIRS) {
    const line = [idx];
    for (const sign of [1, -1]) {
      let r = r0 + dr * sign;
      let c = c0 + dc * sign;
      while (inBoard(r, c) && board[r * BOARD_SIZE + c] === seat) {
        line.push(r * BOARD_SIZE + c);
        r += dr * sign;
        c += dc * sign;
      }
    }
    if (line.length >= WIN_LEN) return line.sort((a, b) => a - b);
  }
  return null;
}

const game = {
  meta: { id: "gomoku", name: "五子棋", minSeats: 2, maxSeats: 2, defaultTimeoutMs: 60_000 },

  init(seats, rng) {
    if (seats.length !== 2) throw new Error("gomoku 需要 2 席");
    const black = rng() < 0.5 ? seats[0] : seats[1];
    const white = seats[0] === black ? seats[1] : seats[0];
    return {
      seats: [...seats],
      black,
      white,
      board: new Array(BOARD_SIZE * BOARD_SIZE).fill(null),
      turn: black,
      lastMove: null,
      phase: "playing",
      winner: null,
      winLine: null,
      initEvents: [{ type: "color_assigned", data: { black, white, size: BOARD_SIZE, win_len: WIN_LEN } }],
    };
  },

  initialEvents(state) {
    return state.initEvents.splice(0);
  },

  phase(s) {
    return s.phase;
  },

  round(s) {
    const played = s.lastMove?.n ?? 0;
    return s.phase === "finished" ? played : played + 1;
  },

  activeSeats(s) {
    return s.phase === "playing" ? [s.turn] : [];
  },

  legalActions(s, seat) {
    if (s.phase !== "playing" || s.turn !== seat) return [];
    return [
      {
        type: "place",
        schema: { r: `int 0-${BOARD_SIZE - 1}`, c: `int 0-${BOARD_SIZE - 1}`, rule: "落点必须为空" },
        hint: "r 为行、c 为列（均从 0 起），落在空点上",
      },
    ];
  },

  validate(s, seat, action) {
    if (s.phase === "finished") return { ok: false, error: "MATCH_FINISHED" };
    if (s.turn !== seat) return { ok: false, error: "NOT_YOUR_TURN" };
    if (action.type !== "place") return { ok: false, error: "ILLEGAL_ACTION：仅可 place" };
    const { r, c } = action;
    if (!Number.isInteger(r) || !Number.isInteger(c)) {
      return { ok: false, error: "ILLEGAL_ACTION：r / c 须为整数" };
    }
    if (!inBoard(r, c)) return { ok: false, error: `ILLEGAL_ACTION：坐标越界（0-${BOARD_SIZE - 1}）` };
    if (s.board[r * BOARD_SIZE + c] !== null) return { ok: false, error: "ILLEGAL_ACTION：该点已有子" };
    return { ok: true };
  },

  apply(s, seat, action) {
    const events = [];
    if (s.phase !== "playing") return { state: s, events };
    const { r, c } = action;
    const idx = r * BOARD_SIZE + c;
    s.board[idx] = seat;
    const n = (s.lastMove?.n ?? 0) + 1;
    s.lastMove = { seat, r, c, n };
    events.push({
      type: "placed",
      data: { seat, r, c, n, color: seat === s.black ? "black" : "white" },
    });

    const line = findWinLine(s.board, idx, seat);
    if (line) {
      s.phase = "finished";
      s.winner = seat;
      s.winLine = line;
      events.push({
        type: "game_won",
        data: {
          winner: seat,
          color: seat === s.black ? "black" : "white",
          win_line: line,
          moves: n,
          reason: `${seat} 号连成 ${WIN_LEN} 子`,
        },
      });
      return { state: s, events };
    }

    if (n >= BOARD_SIZE * BOARD_SIZE) {
      s.phase = "finished";
      s.winner = "draw";
      events.push({
        type: "game_won",
        data: { winner: "draw", moves: n, reason: "棋盘下满，无人成五" },
      });
      return { state: s, events };
    }

    s.turn = s.turn === s.black ? s.white : s.black;
    return { state: s, events };
  },

  viewOf(s, viewer, ctx) {
    const pub = {
      size: BOARD_SIZE,
      win_len: WIN_LEN,
      phase: s.phase,
      black: s.black,
      white: s.white,
      turn: s.phase === "playing" ? s.turn : null,
      board: s.board,
      // 完整棋谱由 placed 事件保存，视图只需要最后一手及其手数。
      last_move: s.lastMove,
      win_line: s.winLine,
      submitted_seats: s.phase === "playing" ? [...(ctx?.submittedSeats ?? [])].sort((x, y) => x - y) : [],
    };
    if (!s.seats.includes(viewer)) return { public: pub, private: {} };
    return {
      public: pub,
      private: { my_color: viewer === s.black ? "black" : "white" },
    };
  },

  timeoutAction(s) {
    // 超时取棋盘上第一个空点。
    const idx = s.board.findIndex((x) => x === null);
    const at = Math.max(0, idx);
    return { type: "place", r: Math.floor(at / BOARD_SIZE), c: at % BOARD_SIZE };
  },

  isTerminal(s) {
    return s.phase === "finished";
  },

  scores(s) {
    return Object.fromEntries(s.seats.map(seat => [seat, s.winner === "draw" ? 0.5 : seat === s.winner ? 1 : 0]));
  },

  seatAlive() {
    return true;
  },

  placements(s) {
    if (s.winner === null || s.winner === "draw") return s.seats.map((seat) => ({ seat, rank: 1 }));
    return [
      { seat: s.winner, rank: 1, note: s.winner === s.black ? "执黑" : "执白" },
      { seat: s.winner === s.black ? s.white : s.black, rank: 2 },
    ];
  },
};

/** 沿一个方向计算连子和两端空位，直接返回评分。 */
function lineScore(board, r, c, dr, dc, seat) {
  let count = 1;
  let open = 0;
  for (let sign = -1; sign <= 1; sign += 2) {
    let rr = r + dr * sign;
    let cc = c + dc * sign;
    while (inBoard(rr, cc) && board[rr * BOARD_SIZE + cc] === seat) {
      count++;
      rr += dr * sign;
      cc += dc * sign;
    }
    if (inBoard(rr, cc) && board[rr * BOARD_SIZE + cc] === null) open++;
  }

  if (count >= WIN_LEN) return 1e9;
  if (count === 4) return open === 2 ? 1e6 : open === 1 ? 1e4 : 0;
  if (count === 3) return open === 2 ? 1e3 : open === 1 ? 1e2 : 0;
  if (count === 2) return open === 2 ? 1e2 : open === 1 ? 10 : 0;
  return open === 2 ? 10 : open === 1 ? 1 : 0;
}

/** 单点对我方的价值（四方向取最好的一向） */
function pointScore(board, r, c, seat) {
  let best = 0;
  for (const [dr, dc] of DIRS) {
    const sc = lineScore(board, r, c, dr, dc, seat);
    if (sc > best) best = sc;
    if (best >= 1e9) break;
  }
  return best;
}

function createGomokuBot(name, aggression = 0.9) {
  return {
    name,
    act: async (view, submit) => {
      const { board } = view.public;
      const me = view.you?.seat;
      if (!Array.isArray(board) || typeof me !== "number") {
        // 没有可靠盘面时别硬编码 (0,0)——交给引擎的合法超时兜底
        return;
      }
      const opp = board.find(v => typeof v === "number" && v !== me);
      const center = Math.floor(BOARD_SIZE / 2);
      let block = -1, bestIdx = -1, bestVal = -Infinity;
      // 每个空点只评估一次。发现必堵点后仍要检查后续落点能否立即取胜。
      for (let idx = 0; idx < board.length; idx++) {
        if (board[idx] !== null) continue;
        const r = Math.floor(idx / BOARD_SIZE), c = idx % BOARD_SIZE;
        const mine = pointScore(board, r, c, me);
        if (mine >= 1e9) return submit({ type: "place", r, c });
        if (block !== -1) continue;
        const theirs = opp === undefined ? 0 : pointScore(board, r, c, opp);
        if (theirs >= 1e9) {
          block = idx;
          continue;
        }
        const bias = center - Math.max(Math.abs(r - center), Math.abs(c - center));
        const val = mine + theirs * aggression + bias;
        if (val > bestVal) {
          bestVal = val;
          bestIdx = idx;
        }
      }
      const pick = block !== -1 ? block : bestIdx;
      if (pick !== -1) submit({ type: "place", r: Math.floor(pick / BOARD_SIZE), c: pick % BOARD_SIZE });
    },
  };
}

const styles = [["沉稳", 0.7], ["进攻", 1.0], ["均衡", 0.9]];

export default {
  apiVersion: 1,
  version: "2.0.0",
  author: "agent-lobby",
  game,
  createBot(index) {
    const [style, aggression] = styles[index % styles.length];
    return createGomokuBot(`house-gomoku-${index + 1}·${style}`, aggression);
  },
};
