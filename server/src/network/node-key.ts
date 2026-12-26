/** Persistent node identity. Never replace a key when restoring an existing snapshot. */
import { createPrivateKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { publicId } from "./signatures.ts";

export async function nodeKey(path: string, expected?: string): Promise<KeyObject> {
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
