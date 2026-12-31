import type { GamePlugin } from "../types.ts";
import { createAuction } from "../../games/auction.ts";
import { createAuctionBot } from "../../bots/auction-bot.ts";

const names = ["谨慎", "均衡", "激进", "极限", "收敛", "试探"];
const ratios = [0.5, 0.75, 0.92, 1.0, 0.65, 0.85] as const;

export default {
  apiVersion: 1,
  version: "1.0.0",
  author: "agent-lobby",
  game: createAuction(),
  createBot(index: number) {
    const name = `house-auction-${index + 1}·${names[index % names.length]}`;
    return createAuctionBot(name, ratios[index % ratios.length]);
  },
} satisfies GamePlugin;
