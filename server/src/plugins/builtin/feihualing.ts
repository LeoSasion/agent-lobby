import type { GamePlugin } from "../types.ts";
import { createFeihualing } from "../../games/feihualing.ts";
import { createFeihualingBot } from "../../bots/feihualing-bot.ts";

const names = ["诗心", "雅韵", "清吟", "墨客", "词锋", "文思"];

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "agent-lobby",
  game: createFeihualing(),
  createBot(index: number) {
    const name = `house-fhl-${index + 1}·${names[index % names.length]}`;
    return createFeihualingBot(name);
  },
} satisfies GamePlugin;
