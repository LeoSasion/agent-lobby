import type { GamePlugin } from "../types.ts";
import { createJungleChess } from "../../games/jungle-chess.ts";
import { createJungleBot } from "../../bots/jungle-bot.ts";

const names = ["稳健", "凶狠", "保守"];
const caution = [1.0, 0.6, 1.4] as const;

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "agent-lobby",
  game: createJungleChess(),
  createBot(index: number) {
    const name = `house-jungle-${index + 1}·${names[index % names.length]}`;
    return createJungleBot(name, caution[index % caution.length]);
  },
} satisfies GamePlugin;
