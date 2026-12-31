import type { GamePlugin } from "../types.ts";
import { createLiarsDice } from "../../games/liars-dice.ts";
import { createRuleBot } from "../../bots/rule-bot.ts";

const names = ["谨慎", "均衡", "激进", "稳健", "灵活"];
const styles = [0.3, 0.5, 0.7, 0.45, 0.65] as const;

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "agent-lobby",
  game: createLiarsDice(),
  createBot(index: number) {
    const name = `house-bot-${index + 1}·${names[index % names.length]}`;
    return createRuleBot(name, styles[index % styles.length]);
  },
} satisfies GamePlugin;
