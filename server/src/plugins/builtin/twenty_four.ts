import type { GamePlugin } from "../types.ts";
import { createTwentyFour } from "../../games/twenty-four.ts";
import { createTwentyFourBot } from "../../bots/twenty-four-bot.ts";

const names = ["快手", "稳妥", "细算", "扫荡", "冷静", "直觉"];

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "agent-lobby",
  game: createTwentyFour(),
  createBot(index: number) {
    const name = `house-24-${index + 1}·${names[index % names.length]}`;
    return createTwentyFourBot(name);
  },
} satisfies GamePlugin;
