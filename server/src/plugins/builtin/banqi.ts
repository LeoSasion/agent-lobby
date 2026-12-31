import type { GamePlugin } from "../types.ts";
import { createBanqi } from "../../games/banqi.ts";
import { createBanqiBot } from "../../bots/banqi-bot.ts";

const names = ["翻云", "覆雨", "算无遗策", "沉稳", "急进", "老辣"];

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "agent-lobby",
  game: createBanqi(),
  createBot(index: number) {
    const name = `house-banqi-${index + 1}·${names[index % names.length]}`;
    return createBanqiBot(name);
  },
} satisfies GamePlugin;
