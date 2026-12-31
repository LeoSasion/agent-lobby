import type { SeatDriver } from "../arena/match.ts";
import { builtinGame } from "../plugins/builtins.ts";

export interface HouseBot {
  driver: SeatDriver;
  agent: string;
  name: string;
}

/** 插件决定补位策略，大厅负责为每个席位分配稳定身份。省略工厂时兼容原有内置游戏调用。 */
export function houseBotsFor(
  gameId: string,
  count: number,
  createBot?: (index: number) => SeatDriver,
): HouseBot[] {
  if (count <= 0) return [];
  const factory = createBot ?? builtinGame(gameId)?.createBot;
  if (!factory) throw new Error(`No house bot for game: ${gameId}`);
  return Array.from({ length: count }, (_, index) => {
    const driver = factory(index);
    return { driver, agent: `house:${gameId}:${index + 1}`, name: driver.name };
  });
}
