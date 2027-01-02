import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

// Run the shipped browser controls with a delayed HTTP adapter and a manual clock.
// This test evaluates only the repository's own page code, never a game package.
const html = await readFile(new URL("../../../web/index.html", import.meta.url), "utf8");
function section(start, end) {
  const i = html.indexOf(start);
  const j = html.indexOf(end, i + 1);
  assert.ok(i > 0 && j > i, "missing browser control " + start);
  return html.slice(i, j);
}

test("an open tab follows its planet's removals, empty catalog and relisting", async () => {
  const relay = { id: "relay", name: "接力", records: "ranked" };
  const board = { id: "othello", name: "黑白棋", records: "replay" };
  let games = [board, relay], renders = 0, timers = 0;
  // Rebuilding a native select defaults to its first option.
  const select = { value: "", set innerHTML(_) { this.value = games[0]?.id ?? ""; } };
  const c = {
    CACHE: { games: [] }, ROOM: {}, LB: {}, GAME_NAMES: {}, boardsTimer: null,
    api: async () => ({ games }), $: key => key === "#p-game" ? select : {},
    catGames: () => null, esc: String, renderPlayPicker() { renders++; },
    railHtml() {}, myStatusHtml() {}, loadBoards() {}, setInterval: () => ++timers,
  };
  runInNewContext(section("const listing =", "const gameTerms =") +
    section("let GAMES_READY =", "async function loadLobby()"), c);
  await c.ensureGames();
  select.value = c.ROOM.game = relay.id;
  await c.ensureGames();
  assert.equal(renders, 1);
  games = [relay];
  await c.ensureGames();
  assert.equal(select.value, relay.id);
  assert.equal(c.ROOM.game, relay.id);
  games = [board];
  await c.ensureGames();
  assert.equal(select.value, "");
  assert.equal(c.ROOM.game, null);
  assert.equal(c.LB.game, null);
  games = [];
  await c.ensureGames();
  assert.equal(c.CACHE.games.length, 0);
  games = [relay];
  await c.ensureGames();
  assert.equal(select.value, relay.id);
  assert.equal(c.LB.game, relay.id);
  assert.equal(timers, 1);
});

test("plugin tables label simple fields and distinguish win/loss scores from point totals", () => {
  const c = { esc: value => String(value).replaceAll("<", "&lt;") };
  runInNewContext(section("const displayLabel =", "const noGames =") +
    section("function pluginState(", "function renderPlugin("), c);
  const labels = { red: "红光", blue: "蓝光" };
  assert.equal(c.displayValue({ red: 5, blue: 2 }, labels), "红光  5\n蓝光  2");
  for (const value of [{ red: 5, gold: 3 }, { red: { blue: 2 } }, [1, 2]]) {
    assert.equal(c.displayValue(value, labels), JSON.stringify(value));
  }
  assert.match(c.pluginState("局面", { lights: { red: "<5" } }, labels), /红光  &lt;5/);
  assert.match(c.pluginResult({ scores: { 1: 1, 2: 0 } }), /本局胜负.*1号.*胜.*2号.*负/);
  assert.match(c.pluginResult({ scores: { 1: 0.5, 2: 0.5 } }), /本局胜负.*平.*平/);
  assert.match(c.pluginResult({ scores: { 1: 10, 2: 1 } }), /各席得分.*10.*2号.*1/);
});

test("refreshing the board keeps the active form until the decision changes", () => {
  const c = {};
  runInNewContext(section("function renderTurnForm(", "const cmdEl ="), c);
  const box = {
    set innerHTML(html) {
      this.board = html;
      this.lastElementChild = {
        dataset: {},
        insertAdjacentHTML: (_, updated) => { this.board = updated; },
      };
      this.firstChild = { remove: () => { this.firstChild = this.lastElementChild; } };
    },
  };
  const view = { game: "liars_dice", match_id: "m1", turn: 1, you: { seat: 1, active: true },
    legal_actions: [{ type: "bid" }] };
  c.renderTurnForm(view, box, "opening");
  const form = box.lastElementChild;
  assert.match(form.innerHTML, /bid-qty/);
  c.renderTurnForm({ ...view, ms_remaining: 9000 }, box, "updated");
  assert.equal(box.board, "updated");
  assert.equal(box.lastElementChild, form);
  c.renderTurnForm({ ...view, turn: 4 }, box, "next");
  assert.notEqual(box.lastElementChild, form);
});

test("board moves and simultaneous choices send the turn that produced their controls", () => {
  const c = { esc: String, PEVS: [], MEVS: [], seatNames: () => ({}), phaseName: String };
  runInNewContext(section("function renderGomoku(", "/* r37") +
    section("const GAME_META =", "/* r47") +
    section("function dilemmaOrder(", "function renderHoldem(") +
    section("function renderTurnForm(", "const cmdEl ="), c);
  const panel = { dataset: {} };
  const box = { lastElementChild: panel, querySelector: () => panel };
  const view = { turn: 7, round: 1, phase: "playing", you: { seat: 2, active: true }, legal_actions: [{ type: "move" }] };
  c.renderGomoku({ ...view, game: "gomoku", public: { black: 2, white: 1, board: Array(225).fill(null) } }, box, true);
  assert.equal((box.innerHTML.match(/type:'place',r:\d+,c:\d+},7\)/g) ?? []).length, 225);
  const round = { round: 1, choices: { 1: "cooperate", 2: "betray" }, payoff: { 1: 0, 2: 5 }, totals: { 1: 0, 2: 5 } };
  const duel = { ...view, game: "dilemma", round: 2, public: { seats: [1, 2], totals: round.totals, history: [round] } };
  c.renderDilemma(duel, box, true);
  assert.match(c.gameHeadHTML(duel, true), /2号总分<\/i><b>5.*1号总分<\/i><b>0/);
  assert.match(panel.innerHTML, /choice:'cooperate'},7\)/);
  assert.match(panel.innerHTML, /choice:'betray'},7\)/);
  assert.match(box.innerHTML, /我的分差<b>\+5/);
  assert.match(box.innerHTML, /mx hot"><b>5<\/b><i>0/);
  c.renderDilemma(duel, box, false);
  assert.match(c.gameHeadHTML(duel, false), /1号总分<\/i><b>0.*2号总分<\/i><b>5/);
  assert.match(box.innerHTML, /1号的分差<b>-5/);
  assert.match(box.innerHTML, /mx hot"><b>0<\/b><i>5/);
});

test("auction previews personal profit and cash separately before submitting", () => {
  const submit = {}, preview = {};
  const c = { $: selector => selector === "#au-submit" ? submit : preview };
  runInNewContext(section("function previewAuctionBid(", "const cmdEl ="), c);
  for (const [bid, disabled, message] of [
    [12, false, "若得标，净收益 8，余额 18"],
    [30, false, "若得标，净收益 -10，余额 0"],
    [0, false, "出价 0 等同放弃本件"],
    [31, true, "请输入 0 到 30 的整数"],
    [1.5, true, "请输入 0 到 30 的整数"],
  ]) {
    c.previewAuctionBid({ max: "30", value: String(bid), valueAsNumber: bid }, 20);
    assert.equal(submit.disabled, disabled);
    assert.equal(preview.textContent, message);
  }
});

test("built-in games offer controls for every playable role", () => {
  const c = {};
  runInNewContext(section("function renderActions(", "const cmdEl ="), c);
  for (const [game, moves, labels] of [
    ["auction", ["bid", "pass"], ["出价", "放弃本件"]],
    ["blackjack", ["hit", "stand"], ["要牌", "停牌"]],
    ["twenty_four", ["solve", "pass"], ["交卷", "放弃本题"]],
    ["idiom_chain", ["say", "pass"], ["接龙", "认输出局"]],
    ["feihualing", ["say", "pass"], ["吟诗", "认输出局"]],
    ["turtle_soup", ["ask", "guess"], ["提问", "提交解答"]],
    ["turtle_soup", ["answer"], ["是", "否", "无关", "接近"]],
    ["turtle_soup", ["judge"], ["答对了", "没答中"]],
  ]) {
    const box = {};
    c.renderActions({ game, turn: 7, public: { balance: { 1: 80 } }, you: { seat: 1, active: true },
      legal_actions: moves.map(type => ({ type })) }, box);
    assert.deepEqual([...box.innerHTML.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(m => m[1]), labels);
    for (const type of moves) assert.ok(box.innerHTML.includes("type:'" + type + "'"), game + " " + type);
  }
});

const controls = [
  section("const matchFailed =", "/** r45 观战标题"),
  section("function readTable(", "window.gotoMatch ="),
  section("async function refreshMatchView()", "async function readMatchView(signal)"),
  section("function renderNowCard()", "function renderReplayBar()"),
  section("function pauseReplay()", "window.showPlayPicker ="),
].join("\n");

function stage() {
  const elements = new Map();
  const $ = selector => {
    if (!elements.has(selector)) elements.set(selector, {
      textContent: "", innerHTML: "", classList: { contains: () => true },
      replaceChildren() { this.textContent = ""; },
    });
    return elements.get(selector);
  };
  const timeline = [{ seq: 0, type: "match_started" }, { seq: 3, type: "acted" }, { seq: 180, type: "match_ended" }];
  const requests = [];
  const timers = new Set();
  function api(path, { signal }) {
    return new Promise((resolve, reject) => {
      requests.push({ path, signal, resolve });
      signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    });
  }
  const context = {
    window: {}, document: { querySelector: $ }, $, api, AbortController, AbortSignal,
    GZ: { revision: 0 }, gamePhaseName: v => v.phase,
    setTimeout: fn => { timers.add(fn); return fn; }, clearTimeout: fn => timers.delete(fn), clearInterval() {},
    M: { id: "one", replay: false }, P: { id: "one", token: "test" },
    R: { playing: false, pos: 180, total: 180, seat: "spectator", timeline },
    mSSE: null, mtimer: null, mRender: null, mRefresh: null, mFinalEvents: null,
    MEVS: timeline, CM: { evs: [] }, esc: String, eventGame: () => "star_race",
    renderGame: (view, el) => { el.textContent = view.label; },
    renderLanes() {}, renderLog() {}, renderCommentary() {}, pushCommentary() {},
    evText: e => e.type, reasonHTML: () => "",
    readMatchView: signal => api("view", { signal }),
  };
  runInNewContext(controls, context);
  return { c: context, web: context.window, $, requests, timers };
}
const frame = (label, events = []) => ({ view: { label }, events });
const tick = () => new Promise(resolve => setImmediate(resolve));

test("replay coalesces seeks and preserves public names and absolute event positions across private gaps", async () => {
  const { c, web, $, requests } = stage();
  const first = web.replaySeek(1);
  web.replaySeek(2);
  web.replaySeek(3);
  assert.equal(requests.length, 1);
  requests[0].resolve(frame("late"));
  await tick();
  assert.equal(requests.length, 2);
  assert.match(requests[1].path, /to=3&/);
  assert.notEqual($("#m-game").textContent, "late");
  requests[1].resolve(frame("selected", [{ seq: 3, type: "acted" }]));
  await first;
  assert.equal($("#m-game").textContent, "selected");
  assert.match($("#m-now").innerHTML, /#03/);
  assert.equal(c.MEVS[0].type, "match_started");
  assert.equal(c.MEVS.length, 2);
  assert.equal(c.R.timeline.length, 3);
});

test("changing from a private seat clears the previous frame before any network reply", async () => {
  const { c, web, $, requests } = stage();
  const seat = web.replaySeat("1");
  requests[0].resolve(frame("private", [{ seq: 2, type: "private" }]));
  await seat;
  assert.ok(c.MEVS.some(e => e.type === "private"));
  const observer = web.replaySeat("spectator");
  assert.equal($("#m-game").textContent, "");
  assert.ok(!c.MEVS.some(e => e.type === "private"));
  requests[1].resolve(frame("spectator"));
  await observer;
  assert.equal($("#m-game").textContent, "spectator");
});

test("playback waits for a frame before advancing and leaving cancels the request", async () => {
  const { c, web, $, requests, timers } = stage();
  const first = web.replayToggle();
  assert.equal(timers.size, 0);
  assert.match(requests[0].path, /to=0&/);
  requests[0].resolve(frame("start"));
  await first;
  assert.equal(timers.size, 1);
  const [next] = timers;
  timers.delete(next);
  next();
  assert.equal(timers.size, 0);
  assert.match(requests[1].path, /to=1&/);
  c.stopWatching();
  await tick();
  assert.equal(requests[1].signal.aborted, true);
  assert.equal($("#rp").textContent, "播放");
  assert.equal(timers.size, 0);
});

test("leaving a seat replay clears the table and returning starts a fresh spectator connection", async () => {
  const { c, web, $, requests } = stage();
  const seat = web.replaySeat("1");
  requests[0].resolve(frame("private", [{ seq: 2, type: "private" }]));
  await seat;
  $("#m-replay").textContent = "seat controls";
  const match = $("#v-match");
  match.id = "v-match";
  let visible = true;
  match.classList = { contains: () => visible, toggle: (_, on) => { visible = on; } };
  c.document.body = { classList: { toggle() {} } };
  c.document.querySelectorAll = key => key === ".view" ? [match] : [];
  Object.assign(c, {
    stopPlayPolling() {}, Q: {}, roomsTimer: null, lobbyTimer: null,
    setInterval() {}, loadLobby() {}, resetBoardSelection() {}, startSSE() {},
  });
  runInNewContext(section("function showView(v)", 'document.querySelectorAll("#nav span").forEach((b) => {\n  b.onclick') +
    section("window.gotoMatch =", "function startSSE()"), c);
  c.openTab("lobby");
  assert.equal(c.MEVS.length, 0);
  assert.equal($("#m-game").textContent, "");
  assert.equal($("#m-replay").textContent, "");
  c.openTab("match");
  assert.equal(visible, true);
  assert.equal(c.M.replay, false);
  assert.equal(c.R.seat, "spectator");
  assert.equal(requests.at(-1).path, "view");
  requests.at(-1).resolve({});
});

test("historical rows do not inherit the name of a replacement game", () => {
  const listing = id => id === "relay" ? { rules_id: "relay@1:next", name: "新版" } : null;
  const label = runInNewContext(section("function matchGameName(", "function renderWall()") + "matchGameName",
    { listing, GAME_NAMES: { relay: "新版", othello: "黑白棋" } });
  assert.equal(label({ game: "relay", rules_id: "relay@1:old" }), "relay（历史版本）");
  assert.equal(label({ game: "relay", rules_id: "relay@1:next" }), "新版");
  assert.equal(label({ game: "othello", rules_id: "othello" }), "黑白棋");
  assert.equal(label({ game: "retired", rules_id: "retired@1:old" }), "retired（历史版本）");
});

test("a plugin phase name alone cannot settle a table or announce a failure", () => {
  const { c } = stage();
  const finished = runInNewContext("matchFinished", c);
  const active = { result: null, you: { status: "active" } };
  assert.equal(finished({ ...active, phase: "finished" }), false);
  assert.equal(finished({ ...active, phase: "failed", public: { failed: true } }), false);
  assert.equal(finished({ ...active, phase: "docked", result: { scores: {} } }), true);
  assert.equal(finished({ phase: "finished" }), true);
  assert.equal(finished({ ...active, restored: true }), true);
});

test("an old guess result cannot reveal the ending during playback", async () => {
  const { c, web, $, requests } = stage();
  c.renderGuess = () => { $("#m-guess").textContent = "ending"; };
  runInNewContext(section("function guessVoterId()", "function guessBarsHTML("), c);
  $("#m-guess").textContent = "ending";
  const pending = c.refreshGuess({ game: "undercover", public: {} });
  const seek = web.replaySeek(0);
  requests[0].resolve({ locked: true });
  await pending;
  requests[1].resolve({ view: { phase: "start", round: 1 } });
  await seek;
  assert.equal($("#m-guess").textContent, "");
  assert.equal($("#m-ttl").textContent, "第 1 轮 · start");
});

test("a burst of live events triggers one current view and one follow-up", async () => {
  const { c, requests } = stage();
  const first = c.refreshMatchView();
  for (let i = 0; i < 100; i++) c.refreshMatchView();
  assert.equal(requests.length, 1);
  requests[0].resolve({});
  await tick();
  assert.equal(requests.length, 2);
  requests[1].resolve({});
  await first;
  assert.equal(c.mRefresh, null);
});

function play() {
  const elements = new Map();
  const $ = key => {
    if (!elements.has(key)) elements.set(key, {
      style: {}, textContent: "", value: "", innerHTML: "",
      classList: { add() {}, contains: () => true }, replaceChildren() { this.textContent = ""; },
    });
    return elements.get(key);
  };
  const game = { id: "relay", min_seats: 2, max_seats: 2 };
  const timers = new Map();
  const calls = [];
  const context = {
    $, document: { querySelectorAll: () => [] }, AbortController, AbortSignal,
    P: { running: false, retries: 0 }, Q: {}, ptimer: null, PEVS: [], PSINCE: -1,
    SEATS_DEFAULT: {}, GAME_NAMES: {}, esc: String, gameTerms: () => ({}),
    listing: () => game, canQuickStart: () => true, resetBoardSelection() {}, renderLog() {},
    renderGame: (view, board) => { board.textContent = view.name; },
    matchFinished: view => !!view.result, matchFailed: () => false,
    setTimeout: (fn, ms) => { timers.set(fn, ms); return fn; }, clearTimeout: fn => timers.delete(fn),
    renderPlayPicker() { context.syncPlayControls(); },
    api(path, options) { calls.push(path); return context.reply(path, options); },
    calls, timers,
    async fire(ms) {
      const [fn] = [...timers].find(([, delay]) => delay === ms) ?? [];
      assert.ok(fn, "missing timer " + ms);
      timers.delete(fn);
      await fn();
      await tick();
    },
  };
  context.window = context;
  runInNewContext(section("function syncPlayControls()", "function renderPlayPicker()") +
    section("function enterPlayMatch(", "window.act ="), context);
  return context;
}

const seat = { match_id: "m_1", seat_token: "local", seat_id: 1 };
test("one launch at a time, retry reads without losing the board or submitting a second move", async () => {
  const ui = play();
  const launch = Promise.withResolvers();
  ui.reply = () => launch.promise;
  const pending = ui.startPlay();
  await ui.startPlay();
  await ui.queuePlay();
  assert.equal(ui.calls.length, 1);
  assert.ok(ui.$("#p-start").disabled && ui.$("#p-queue").disabled);
  ui.reply = path => path.endsWith("view") ? { name: "start" } : { events: [] };
  launch.resolve(seat);
  await pending;
  await tick();
  assert.equal(ui.$("#p-board").textContent, "start");
  ui.reply = () => ({ error: "GAME_BUSY" });
  await ui.fire(1200);
  assert.equal(ui.$("#p-board").textContent, "start");
  assert.ok(ui.$("#p-retry").textContent);
  ui.reply = path => path.endsWith("view") ? { name: "next" } : { events: [] };
  await ui.fire(1000);
  assert.equal(ui.$("#p-board").textContent, "next");
  assert.equal(ui.$("#p-retry").textContent, "");
  assert.deepEqual(ui.calls.filter(p => p.startsWith("/lobby/")), ["/lobby/quickstart"]);
});

test("a cancellation racing with matchmaking recovers the assigned seat", async () => {
  const ui = play();
  ui.reply = () => ({ ticket_id: "t", token: "local", status: "waiting", seats: 2, position: 1 });
  await ui.queuePlay();
  assert.equal(ui.$("#p-queue").textContent, "取消匹配");
  ui.reply = (path, opts) => {
    if (opts.method === "DELETE") return { error: "QUEUE_ALREADY_MATCHED" };
    if (path.startsWith("/lobby/")) return { ...seat, status: "matched" };
    if (path.endsWith("/view")) return { name: "match" };
    return { events: [] };
  };
  await ui.queuePlay();
  await tick();
  assert.equal(ui.P.token, seat.seat_token);
  assert.equal(ui.Q.id, null);
  assert.equal(ui.$("#p-board").textContent, "match");
  assert.ok(ui.$("#p-queue").disabled);
});
