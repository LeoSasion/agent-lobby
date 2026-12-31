import type { GamePlugin } from "../types.ts";
import { createWerewolfLite } from "../../games/werewolf-lite.ts";
import { createWerewolfBot } from "../../bots/werewolf-bot.ts";

const names = ["冷静", "活跃", "沉默", "激进", "温和", "谨慎"];

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "agent-lobby",
  game: createWerewolfLite(),
  minPhaseMs: 4000,
  factions: { role: "werewolf", label: "狼", headlines: { good: "好人阵营胜", wolves: "狼人阵营胜" } },
  createBot(index: number) {
    const name = `house-ww-${index + 1}·${names[index % names.length]}`;
    return createWerewolfBot(name, index);
  },
} satisfies GamePlugin;
