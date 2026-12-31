import type { GamePlugin } from "../types.ts";
import { createDilemma } from "../../games/dilemma.ts";
import { createDilemmaBot } from "../../bots/dilemma-bot.ts";

const names = ["一报还一报", "冷酷触发", "赢留输改", "老好人", "永久背叛"];
const styles = ["tft", "grim", "pavlov", "coop", "betray"] as const;

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "agent-lobby",
  game: createDilemma(),
  createBot(index: number) {
    const name = `house-dilemma-${index + 1}·${names[index % names.length]}`;
    return createDilemmaBot(name, styles[index % styles.length]);
  },
} satisfies GamePlugin;
