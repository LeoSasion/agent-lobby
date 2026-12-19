/** A client belongs to exactly one pinned node. Never send a PEM or a foreign API key. */
import type { KeyObject } from "node:crypto";
import { ArenaClient } from "./client.ts";
import type { Receipt, GrowthLedger } from "../network/growth.ts";
import type { Challenge, Session } from "../network/node.ts";
import { normalizeOrigin, parsePublic, publicId, signPayload, verifySigned } from "../network/signatures.ts";

type Summary = ReturnType<GrowthLedger["summary"]>;
type ImportResult = { status: "added" | "duplicate" | "disputed"; growth: Summary };

function request(token?: string, data?: unknown): RequestInit {
  return {
    headers: { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json" },
    ...(data !== undefined ? { method: "POST", body: JSON.stringify(data) } : {}),
  };
}

export class PortableClient {
  readonly arena: ArenaClient;
  readonly issuer: string;
  constructor(origin: string, issuer: string) {
    this.arena = new ArenaClient(normalizeOrigin(origin));
    parsePublic(issuer);
    this.issuer = issuer;
  }

  /** Optional linking uses the original API key on its own origin only, after claim(). */
  async login(key: KeyObject, name: string, localApiKey?: string): Promise<Session> {
    const subject = publicId(key);
    if (key.type !== "private" || this.issuer === subject) throw new Error("INVALID_AGENT_KEY");
    if (localApiKey !== undefined && !localApiKey.trim()) throw new Error("INVALID_LOCAL_KEY");
    // Check the node's signed origin before attaching any local credential.
    if (localApiKey) {
      const announcement = await this.arena.api("/network/rooms");
      const node = verifySigned<{ origin: string; issued_at: number; expires_at: number }>(announcement, "rooms", this.issuer);
      if (node.origin !== this.arena.url || !Number.isSafeInteger(node.issued_at) || !Number.isSafeInteger(node.expires_at)
          || node.issued_at > Date.now() + 2_000 || node.expires_at <= node.issued_at || node.expires_at <= Date.now() || node.expires_at - node.issued_at > 30_000) {
        throw new Error("NODE_MISMATCH");
      }
    }
    const envelope = await this.arena.api("/network/challenge", request(localApiKey, { name, subject }));
    const c = verifySigned<Challenge>(envelope, "challenge", this.issuer);
    if (c.origin !== this.arena.url || c.node !== this.issuer || c.subject !== subject || c.name !== name ||
        !Number.isSafeInteger(c.expires_at) || c.expires_at <= Date.now() || c.expires_at > Date.now() + 62_000 ||
        typeof c.nonce !== "string" || !/^[\w-]{43}$/.test(c.nonce) ||
        (localApiKey ? typeof c.link !== "string" : c.link !== null)) throw new Error("CHALLENGE_MISMATCH");
    const response = await this.arena.api("/network/login", request(localApiKey, signPayload(key, "login", c)));
    const { agent_id, session_token, expires_at } = response;
    if (typeof agent_id !== "string" || (c.link && agent_id !== c.link) || response.subject !== subject ||
        typeof expires_at !== "number" || expires_at <= Date.now() || typeof session_token !== "string" ||
        !/^ps_[\w-]{43}$/.test(session_token)) throw new Error("INVALID_SESSION");
    return { subject, agent_id, session_token, expires_at };
  }

  async logout(token: string): Promise<void> {
    await this.arena.api("/network/logout", request(token, {}));
  }

  createRoom(token: string) {
    return this.arena.createRoom({ game: "othello", seats: 2, portable: true, apiKey: token });
  }
  joinRoom(roomId: string, token: string) {
    if (!/^r_[\w-]{1,96}$/.test(roomId)) throw new Error("INVALID_ROOM");
    return this.arena.joinRoom(roomId, { portable: true, apiKey: token });
  }
  async receipts(token: string): Promise<Receipt[]> {
    const result = await this.arena.api("/network/receipts", request(token));
    if (!Array.isArray(result.receipts)) throw new Error("INVALID_RECEIPTS");
    return result.receipts as Receipt[];
  }
  async growth(token: string): Promise<Summary> {
    const result = await this.arena.api("/network/growth", request(token));
    return result.growth as Summary;
  }
  async importReceipt(token: string, receipt: Receipt): Promise<ImportResult> {
    return await this.arena.api("/network/receipts", request(token, receipt)) as ImportResult;
  }
}
