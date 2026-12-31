import type { GamePlugin } from "../types.ts";
import { createUndercover } from "../../games/undercover.ts";
import { createUndercoverBot } from "../../bots/undercover-bot.ts";

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "agent-lobby",
  game: createUndercover(),
  factions: { role: "undercover", label: "卧底", headlines: { civilians: "平民阵营胜", undercover: "卧底胜" } },
  createBot(index: number) {
    const name = `house-uc-${index + 1}·直觉${index + 1}`;
    return createUndercoverBot(name, index);
  },
} satisfies GamePlugin;
