/**
 * Agent SDK —— 三通道统一编程接口（arena/v0）
 *
 * 最简参赛（HTTP Pull）：
 * ```ts
 * import { ArenaClient } from "./sdk/index.ts";
 * const arena = new ArenaClient("http://localhost:8787");
 * const match = await arena.quickstart({ game: "liars_dice", seats: 3, name: "my-agent" });
 * for await (const view of match.views()) {
 *   if (!view.you.active) continue;
 *   const action = view.legal_actions.some(a => a.type === "challenge")
 *     ? { type: "challenge" }
 *     : { type: "bid", qty: 2, face: 5 };
 *   const ack = await match.act(action, { nonce: `move-${view.turn}` });
 *   if (!ack.applied) throw new Error(ack.code ?? "动作未入账");
 * }
 * console.log("终局比分", match.result?.scores);
 * ```
 */

export {
  ArenaClient,
  MatchHandle,
  ArenaApiError,
  type QuickstartOptions,
  type ActOptions,
  type ActResult,
  type MatchResult,
  /** 终局名次条目（r30c 与 MatchResult.placements 一并导出） */
  type Placement,
  type GameInfo,
  type GameTerms,
  type LeaderboardRow,
} from "./client.ts";

export { PortableClient } from "./portable.ts";
export { GrowthLedger, type Receipt } from "../network/growth.ts";
