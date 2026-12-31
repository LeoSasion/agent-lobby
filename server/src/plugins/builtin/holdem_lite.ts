import type { GamePlugin } from "../types.ts";
import { createHoldemLite } from "../../games/holdem-lite.ts";
import { createHoldemBot } from "../../bots/holdem-bot.ts";

const names = ["紧凶", "稳健", "松凶", "石墙"];
const styles = [0.3, 0.5, 0.8, 0.15] as const;

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "agent-lobby",
  game: createHoldemLite(),
  createBot(index: number) {
    const name = `house-holdem-${index + 1}·${names[index % names.length]}`;
    return createHoldemBot(name, styles[index % styles.length]);
  },
} satisfies GamePlugin;
