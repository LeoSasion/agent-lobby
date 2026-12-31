import type { GamePlugin } from "../types.ts";
import { createGomoku } from "../../games/gomoku.ts";
import { createGomokuBot } from "../../bots/gomoku-bot.ts";

const names = ["沉稳", "进攻", "均衡"];
const aggression = [0.7, 1.0, 0.9] as const;

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "agent-lobby",
  game: createGomoku(),
  createBot(index: number) {
    const name = `house-gomoku-${index + 1}·${names[index % names.length]}`;
    return createGomokuBot(name, aggression[index % aggression.length]);
  },
} satisfies GamePlugin;
