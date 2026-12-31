import type { GamePlugin } from "../types.ts";
import { createTurtleSoup } from "../../games/turtle-soup.ts";
import { createTurtleBot } from "../../bots/turtle-bot.ts";

const names = ["冷静", "好奇", "固执", "跳脱", "细致", "急躁"];

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "agent-lobby",
  game: createTurtleSoup(),
  createBot(index: number) {
    const name = `house-turtle-${index + 1}·${names[index % names.length]}`;
    return createTurtleBot(name, index);
  },
} satisfies GamePlugin;
