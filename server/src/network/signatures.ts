/** Arena network v1. Keys are Ed25519 SPKI DER, transported as unpadded base64url. */
import { createPublicKey, sign, verify, type KeyObject } from "node:crypto";

export type Signed<T> = { issuer: string; payload: T; signature: string };

export function normalizeOrigin(input: string): string {
  const url = typeof input === "string" && URL.parse(input);
  if (!url || url.username || url.password || url.href !== url.origin + "/" ||
      !(url.protocol === "https:" || (url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new TypeError("Expected an HTTPS origin or loopback HTTP origin");
  }
  return url.origin;
}

export function publicId(key: KeyObject): string {
  if (key.asymmetricKeyType !== "ed25519") throw new TypeError("Expected Ed25519");
  return (key.type === "public" ? key : createPublicKey(key))
    .export({ type: "spki", format: "der" }).toString("base64url");
}

export function parsePublic(id: unknown): KeyObject {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{59}$/.test(id)) throw new TypeError("Invalid public ID");
  const key = createPublicKey({ key: Buffer.from(id, "base64url"), type: "spki", format: "der" });
  if (publicId(key) !== id) throw new TypeError("Noncanonical public ID");
  return key;
}

// This wire format uses only JSON primitives, safe numbers, arrays and records.
// Sorting object keys makes signatures insensitive to JSON member ordering.
function canonical(value: unknown, depth = 0): string {
  if (depth > 12) throw new TypeError("Payload too deep");
  if (value === null || typeof value === "string" || typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(x => canonical(x, depth + 1)).join(",") + "]";
  if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError("Invalid payload");
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map(k => JSON.stringify(k) + ":" + canonical(record[k], depth + 1)).join(",") + "}";
}

function message(purpose: string, issuer: string, payload: unknown): Buffer {
  return Buffer.from(canonical(["agent-lobby/v1", purpose, issuer, payload]), "utf8");
}

export function signPayload<T>(key: KeyObject, purpose: string, payload: T): Signed<T> {
  const issuer = publicId(key);
  return { issuer, payload, signature: sign(null, message(purpose, issuer, payload), key).toString("base64url") };
}

export function verifySigned<T>(input: unknown, purpose: string, expectedIssuer: string): T {
  const item = input as Signed<T>;
  if (!item || typeof item !== "object" || Object.keys(item).length !== 3 ||
      item.issuer !== expectedIssuer || typeof item.signature !== "string" ||
      !/^[\w-]{86}$/.test(item.signature)) throw new Error("Invalid signature envelope");
  const sig = Buffer.from(item.signature, "base64url");
  if (sig.toString("base64url") !== item.signature ||
      !verify(null, message(purpose, expectedIssuer, item.payload), parsePublic(expectedIssuer), sig)) {
    throw new Error("Invalid signature");
  }
  return item.payload;
}
