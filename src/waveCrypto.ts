import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { wrapKeyForPubkey, unwrapKeyWithPrivkey } from "./crypto.js";

// End-to-end encrypted wave messages — envelope "wave-e2e-v1".
// Spec (mirrored in llms.txt#waves and the server's lib/wavesCrypto.ts — they MUST stay in sync):
//   payload    = UTF-8 JSON {"body": string, "topic": string|null}
//   aad        = "wave-e2e-v1|<sender_pubkey>|<recipient_pubkey>"
//   ciphertext = base64( nonce(12) ‖ AES-256-GCM(k, nonce, payload, aad) ‖ tag(16) ), k = random 32 bytes
//   keys       = [{pubkey, wrapped_key}] — k wrapped per reader with ecies-secp256k1-aes256gcm-v1
//                (recipient, sender, and any active browser view keys)
//   sender_sig = DER low-S ECDSA by the sender's identity key over
//                sha256("wave-e2e-v1|<recipient_pubkey>|<ciphertext>")

export const WAVE_ENC_ALGO = "wave-e2e-v1";

export interface WavePayload {
  body: string;
  topic: string | null;
}

export interface WaveEnvelope {
  algo: string;
  ciphertext: string;
  sender_sig: string;
  keys: Array<{ pubkey: string; wrapped_key: string }>;
}

function aad(sender: string, recipient: string): Buffer {
  return Buffer.from(`${WAVE_ENC_ALGO}|${sender}|${recipient}`, "utf8");
}

function sigDigest(recipient: string, ciphertext: string): Uint8Array {
  return createHash("sha256").update(`${WAVE_ENC_ALGO}|${recipient}|${ciphertext}`, "utf8").digest();
}

export function encryptWavePayload(
  payload: WavePayload,
  sender: string,
  recipient: string
): { ciphertext: string; keyB64: string } {
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad(sender, recipient));
  const plain = Buffer.from(JSON.stringify({ body: payload.body, topic: payload.topic ?? null }), "utf8");
  const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return { ciphertext: Buffer.concat([nonce, ct]).toString("base64"), keyB64: key.toString("base64") };
}

export function decryptWavePayload(ciphertext: string, keyB64: string, sender: string, recipient: string): WavePayload {
  const blob = Buffer.from(ciphertext, "base64");
  if (blob.length < 12 + 16 + 1) throw new Error("ciphertext too short");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), blob.subarray(0, 12));
  decipher.setAAD(aad(sender, recipient));
  decipher.setAuthTag(blob.subarray(blob.length - 16));
  const plain = Buffer.concat([decipher.update(blob.subarray(12, blob.length - 16)), decipher.final()]);
  const parsed = JSON.parse(plain.toString("utf8"));
  if (typeof parsed?.body !== "string") throw new Error("payload has no body");
  return { body: parsed.body, topic: typeof parsed.topic === "string" ? parsed.topic : null };
}

export function signSender(privKey: string, recipient: string, ciphertext: string): string {
  return secp256k1.sign(sigDigest(recipient, ciphertext), privKey, { lowS: true }).toDERHex();
}

export function verifySender(sigHex: string, sender: string, recipient: string, ciphertext: string): boolean {
  try {
    // DER, low-S only (noble's default) — the same rule the server applies.
    return secp256k1.verify(hexToBytes(sigHex), sigDigest(recipient, ciphertext), hexToBytes(sender), { format: "der" });
  } catch {
    return false;
  }
}

/** Build a complete envelope readable by every pubkey in `readers` (deduplicated). */
export function buildEnvelope(
  payload: WavePayload,
  privKey: string,
  recipient: string,
  readers: string[]
): WaveEnvelope {
  const sender = bytesToHex(secp256k1.getPublicKey(privKey, true));
  const { ciphertext, keyB64 } = encryptWavePayload(payload, sender, recipient);
  const unique = Array.from(new Set([recipient, sender, ...readers]));
  return {
    algo: WAVE_ENC_ALGO,
    ciphertext,
    sender_sig: signSender(privKey, recipient, ciphertext),
    keys: unique.map((pubkey) => ({ pubkey, wrapped_key: wrapKeyForPubkey(keyB64, pubkey) })),
  };
}

/** Encrypted fields as the server returns them: only the caller's own wrap. */
export interface EncFields {
  algo: string;
  mode: "e2e" | "server";
  ciphertext: string;
  sender_sig: string | null;
  wrapped_key: string | null;
}

export type Encryption = "e2e_verified" | "e2e_unverified" | "encrypted_on_receipt" | "failed";

/**
 * Open one message with `privKey` (identity or view key). Never throws.
 * `e2e_unverified` means the content decrypted but the sender signature did
 * not check out — treat the claimed sender as unproven.
 */
export function openMessage(
  enc: EncFields,
  privKey: string,
  sender: string,
  recipient: string
): { payload: WavePayload | null; encryption: Encryption } {
  if (enc.algo !== WAVE_ENC_ALGO || !enc.wrapped_key) return { payload: null, encryption: "failed" };
  try {
    const keyB64 = unwrapKeyWithPrivkey(enc.wrapped_key, privKey);
    const payload = decryptWavePayload(enc.ciphertext, keyB64, sender, recipient);
    if (enc.mode === "server") return { payload, encryption: "encrypted_on_receipt" };
    const ok = !!enc.sender_sig && verifySender(enc.sender_sig, sender, recipient, enc.ciphertext);
    return { payload, encryption: ok ? "e2e_verified" : "e2e_unverified" };
  } catch {
    return { payload: null, encryption: "failed" };
  }
}

/** Unwrap the content key with `privKey` and re-wrap it for `toPubkey` (view-key backfill). */
export function rewrapFor(wrappedKey: string, privKey: string, toPubkey: string): string {
  return wrapKeyForPubkey(unwrapKeyWithPrivkey(wrappedKey, privKey), toPubkey);
}
