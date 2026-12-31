import type { GamePlugin } from "../types.ts";
import { createOthello } from "../../games/othello.ts";
import { createOthelloBot } from "../../bots/othello-bot.ts";

const names = ["位置流", "吃子流", "蒸发流"];
const styles = [0, 1, 2] as const;

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "agent-lobby",
  game: createOthello(),
  createBot(index: number) {
    const name = `house-othello-${index + 1}·${names[index % names.length]}`;
    return createOthelloBot(name, styles[index % styles.length]);
  },
} satisfies GamePlugin;
