import type { GameModule } from "../games/types.ts";
import type { Action, SeatId, SubmitOptions } from "../protocol.ts";
import { coreEvents } from "./contract.ts";

// Never expose rejected values, exceptions or private game state in an error.
export function check(value: unknown): asserts value {
  if (!value) throw new Error("Invalid plugin response");
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function label(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && !!value.trim();
}

// A byte limit alone does not protect JSON.stringify and downstream consumers
// from excessively deep trees. Treat all data from the VM as untrusted.
export function decode(text: string): unknown {
  function visit(value: unknown, depth: number): void {
    check(depth <= 32);
    if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        check(key !== "__proto__" && key !== "prototype" && key !== "constructor");
        visit(child, depth + 1);
      }
    }
  }
  const value: unknown = JSON.parse(text);
  visit(value, 0);
  return value;
}

export function checkAction(value: unknown): asserts value is Action {
  check(record(value) && label(value.type));
}

export function checkOptions(value: unknown): asserts value is SubmitOptions | undefined {
  if (value === undefined) return;
  check(record(value));
  check(value.nonce === undefined || typeof value.nonce === "string");
  check(value.reasoning === undefined || typeof value.reasoning === "string");
  check(value.turn === undefined || Number.isSafeInteger(value.turn));
}

function checkSeats(value: unknown, seats: SeatId[]) {
  check(Array.isArray(value) && value.length <= seats.length &&
    value.every(seat => seats.includes(seat)) && new Set(value).size === value.length);
}

function checkVisibility(value: unknown, seats: SeatId[]) {
  if (value === "all") return;
  check(record(value));
  checkSeats(value.seats, seats);
}

type Hook = Exclude<keyof GameModule<unknown>, "meta" | "init" | "apply">;
export function checked<K extends Hook>(
  hook: K, value: unknown, seats: SeatId[],
): ReturnType<NonNullable<GameModule<unknown>[K]>> {
  switch (hook) {
    case "initialEvents": // apply().events uses the same contract.
      check(Array.isArray(value));
      for (const event of value) {
        check(record(event) && label(event.type) && !coreEvents.has(event.type));
        check(event.data === undefined || record(event.data));
        if (event.visibility !== undefined) checkVisibility(event.visibility, seats);
      }
      break;
    case "phase":
      check(label(value));
      break;
    case "round":
      check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
      break;
    case "activeSeats":
      checkSeats(value, seats);
      break;
    case "legalActions":
      check(Array.isArray(value));
      for (const action of value) {
        checkAction(action);
        check(action.schema === undefined || record(action.schema));
        check(action.hint === undefined || typeof action.hint === "string");
      }
      break;
    case "validate":
      check(record(value) && (value.ok === true || (value.ok === false && typeof value.error === "string")));
      break;
    case "viewOf":
      check(record(value) && record(value.public) && record(value.private));
      break;
    case "timeoutAction":
      checkAction(value);
      break;
    case "actionVisibility":
      checkVisibility(value, seats);
      break;
    case "placements":
      check(Array.isArray(value) && value.length === seats.length);
      checkSeats(value.map(row => row?.seat), seats);
      for (const row of value) {
        check(Number.isInteger(row.rank) && row.rank >= 1 && row.rank <= seats.length);
        check(row.note === undefined || typeof row.note === "string");
      }
      break;
    case "seatAlive":
    case "isTerminal":
      check(typeof value === "boolean");
      break;
    case "scores":
      check(record(value) && Object.keys(value).length === seats.length &&
        seats.every(seat => Object.hasOwn(value, seat) && Number.isFinite(value[seat])));
      break;
    default:
      hook satisfies never;
      throw new Error("Unknown plugin hook");
  }
  return value as ReturnType<NonNullable<GameModule<unknown>[K]>>;
}
