import type { GameModule } from "../games/types.ts";
import type { SeatDriver } from "../arena/match.ts";

/** A rule package exports this object. Listing policy belongs to the host. */
export interface GamePlugin {
  apiVersion: 1;
  version: string;
  author: string;
  game: GameModule<unknown>;
  /** Optional presentation for faction games that reveal public roles at game_won. */
  factions?: { role: string; label: string; headlines: Readonly<Record<string, string>> };
  minPhaseMs?: number;
  createBot?: (index: number) => SeatDriver;
}

export type Records = "session" | "replay" | "ranked";

export interface ListedGame extends GamePlugin {
  source: "builtin" | "installed" | "embedded";
  /** Snapshot and local leaderboard identity. Never use a display name for this. */
  rulesId: string;
  records: Records;
  warmup: boolean;
  /** 本站提供的纯文本标签，独立于规则包与机器字段。 */
  display?: {
    summary?: string;
    fields?: Readonly<Record<string, string>>;
    phases?: Readonly<Record<string, string>>;
  };
}
