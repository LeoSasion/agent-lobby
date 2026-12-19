/** Local node identity, scoped ephemeral sessions and offline match receipts. */
import { createPrivateKey, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { MatchResult } from "../arena/match.ts";
import { GrowthLedger, type Receipt } from "./growth.ts";
import { parsePublic, publicId, signPayload, verifySigned, type Signed } from "./signatures.ts";
import { buildWitness, OTHELLO_RULES } from "./witness.ts";

export interface Challenge {
  subject: string;
  origin: string;
  node: string;
  name: string;
  link: string | null;
  nonce: string;
  expires_at: number;
}
export interface Session {
  subject: string;
  agent_id: string;
  session_token: string;
  expires_at: number;
}
export type MoveAck = Signed<{
  rules: typeof OTHELLO_RULES; room_id: string; match_id: string; players: string[];
  turn: number; seat: number; cell: number | null;
}>;

export interface NetworkState { issuer: string; receipts: Receipt[] }

export class NetworkError extends Error {
  readonly status: number;
  constructor(code: string, status = 400) { super(code); this.status = status; }
}

async function nodeKey(path: string, expected?: string): Promise<KeyObject> {
  let key: KeyObject;
  try {
    key = createPrivateKey(await readFile(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || expected) throw error;
    key = generateKeyPairSync("ed25519").privateKey;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, key.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  }
  if (expected && publicId(key) !== expected) throw new Error("Network key does not match snapshot");
  return key;
}

function prune<T extends { expires_at: number }>(entries: Map<string, T>, now: number) {
  for (const [id, item] of entries) if (item.expires_at <= now) entries.delete(id);
}

export class RoomNode {
  readonly issuer: string;
  readonly ledger: GrowthLedger;
  readonly #key: KeyObject;
  private pending = new Map<string, Challenge>();
  private active = new Map<string, Session>();

  private constructor(key: KeyObject, trusted: readonly string[]) {
    this.#key = key;
    this.issuer = publicId(key);
    this.ledger = new GrowthLedger(new Set([this.issuer, ...trusted]));
  }
  static async open(path: string, trusted: readonly string[], state?: NetworkState) {
    const node = new RoomNode(await nodeKey(path, state?.issuer), trusted);
    if (state) node.ledger.restore(state.receipts);
    return node;
  }
  snapshot(): NetworkState { return { issuer: this.issuer, receipts: this.ledger.export() }; }

  announce<T>(origin: string, rooms: T[]) {
    const issued_at = Date.now();
    return signPayload(this.#key, "rooms", { origin, issued_at, expires_at: issued_at + 30_000, rooms });
  }

  challenge(origin: string, subject: unknown, name: unknown, link: string | null): Signed<Challenge> {
    const now = Date.now();
    prune(this.pending, now);
    if (this.pending.size >= 4096) throw new NetworkError("TOO_MANY_CHALLENGES", 429);
    if (typeof subject !== "string" || subject === this.issuer || typeof name !== "string" ||
        !name.trim() || name.length > 80 || /[\u0000-\u001f]/.test(name)) throw new NetworkError("INVALID_IDENTITY");
    try { parsePublic(subject); } catch { throw new NetworkError("INVALID_IDENTITY"); }
    const nonce = randomBytes(32).toString("base64url");
    const challenge = { subject, name, link, nonce, node: this.issuer, origin, expires_at: now + 60_000 };
    this.pending.set(nonce, challenge);
    return signPayload(this.#key, "challenge", challenge);
  }

  redeem(origin: string, input: unknown, link: string | null): Challenge {
    const cached = this.pending.get((input as Signed<Challenge>)?.payload?.nonce);
    if (!cached || cached.origin !== origin || cached.link !== link || cached.expires_at <= Date.now()) {
      throw new NetworkError("INVALID_CHALLENGE", 401);
    }
    try {
      const claim = verifySigned<Challenge>(input, "login", cached.subject);
      if (Object.keys(claim).length !== Object.keys(cached).length ||
          (Object.keys(cached) as (keyof Challenge)[]).some(k => claim[k] !== cached[k])) throw Error();
    } catch { throw new NetworkError("INVALID_PROOF", 401); }
    this.pending.delete(cached.nonce);
    return cached;
  }

  issueSession(subject: string, agent_id: string): Session {
    const now = Date.now();
    prune(this.active, now);
    if (this.active.size >= 8192) throw new NetworkError("TOO_MANY_SESSIONS", 429);
    const session_token = "ps_" + randomBytes(32).toString("base64url");
    const session = { session_token, subject, agent_id, expires_at: now + 3600_000 };
    this.active.set(session_token, session);
    return session;
  }
  session(token?: string): Session | undefined {
    if (!token) return;
    const session = this.active.get(token);
    if (session && session.expires_at > Date.now()) return session;
    this.active.delete(token);
  }
  logout(token: string) { this.active.delete(token); }

  acknowledge(game: { roomId: string; players: string[] }, matchId: string,
              turn: number, seat: number, cell: number | null): MoveAck {
    return signPayload<MoveAck["payload"]>(this.#key, "move", {
      rules: OTHELLO_RULES, room_id: game.roomId, match_id: matchId, players: game.players, turn, seat, cell,
    });
  }

  settle(result: MatchResult, roomId: string, players: readonly string[]) {
    const proof = buildWitness(result, roomId, players);
    const receipt = signPayload(this.#key, "match", { proof, finished_at: Date.now() });
    return this.ledger.accept(receipt, proof.players[0]);
  }
}
