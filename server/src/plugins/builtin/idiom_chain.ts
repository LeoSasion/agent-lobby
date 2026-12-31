import type { GamePlugin } from "../types.ts";
import { createIdiomChain } from "../../games/idiom-chain.ts";
import { createIdiomBot } from "../../bots/idiom-bot.ts";

const names = ["博闻", "强记", "机锋", "老成", "敏捷", "沉稳"];

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "agent-lobby",
  game: createIdiomChain(),
  createBot(index: number) {
    const name = `house-idiom-${index + 1}·${names[index % names.length]}`;
    return createIdiomBot(name);
  },
} satisfies GamePlugin;
