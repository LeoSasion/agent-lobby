import type { GamePlugin } from "../types.ts";
import { createBlackjack } from "../../games/blackjack.ts";
import { createBlackjackBot } from "../../bots/blackjack-bot.ts";

const names = ["守成", "激进", "老练", "稳手", "冷面", "机敏"];

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "agent-lobby",
  game: createBlackjack(),
  createBot(index: number) {
    const name = `house-bj-${index + 1}·${names[index % names.length]}`;
    return createBlackjackBot(name);
  },
} satisfies GamePlugin;
