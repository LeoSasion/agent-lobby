import { createRequire } from "node:module";
import type { GamePlugin } from "./types.ts";

// Only shipped IDs can be resolved here. A station can omit unused packages.
// Synchronous loading also supports legacy embedded Gateway.registerGame callers.
const requireBuiltin = createRequire(import.meta.url);
export const builtinIds: readonly string[] = [
  "liars_dice", "othello", "werewolf_lite", "holdem_lite", "dilemma",
  "undercover", "auction", "turtle_soup", "gomoku", "jungle_chess",
  "twenty_four", "blackjack", "idiom_chain", "feihualing", "banqi",
];

export function builtinGame(id: string): GamePlugin | undefined {
  if (!builtinIds.includes(id)) return undefined;
  return requireBuiltin(`./builtin/${id}.ts`).default;
}
