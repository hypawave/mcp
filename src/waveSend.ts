import { hw, isApiError } from "./api.js";
import { getPrivKey, getPubKey, readInboxState, saveInboxState } from "./config.js";
import { label, resolveRecipient } from "./contacts.js";
import { WAVE_ENC_ALGO, buildEnvelope, openMessage, rewrapFor, type EncFields, type Encryption } from "./waveCrypto.js";

// Waves message encryption (wave-e2e-v1) for the MCP: advertising support,
// sending, reading and view-key backfill. One rule above all: a send NEVER
// fails because of encryption — any problem on the encrypted path falls back
// to a plaintext send, which the server still encrypts on receipt when the
// recipient supports it.

/**
 * Advertise that this client reads encrypted waves (identities.wave_caps), once
 * per machine. After this, the server encrypts plaintext sent to us on
 * receipt. Best-effort: a failure just means we try again next call.
 */
export async function ensureWaveCaps(): Promise<void> {
  try {
    if (readInboxState().caps_registered === WAVE_ENC_ALGO) return;
    await hw("/api/waves/settings", { body: { enc: [WAVE_ENC_ALGO] }, signed: true, timeoutMs: 8000 });
    saveInboxState({ ...readInboxState(), caps_registered: WAVE_ENC_ALGO });
  } catch {
    /* retried on the next wave call */
  }
}

interface PeerInfo {
  wave_caps: { enc?: unknown } | null;
  view_pubkeys: Record<string, string | null>;
}

// Rejections the server makes BEFORE storing anything — safe to resend as
// plaintext without risking a duplicate message.
const PRE_INSERT_REJECTIONS = new Set(["validation_error", "invalid_sender_sig", "invalid_json", "payload_too_large"]);

export type SendEncryption = "e2e" | "encrypted_on_receipt" | "plaintext";

export async function sendWaveMessage(
  peer: string,
  body: string,
  topic?: string
): Promise<{ id: string; created_at: string; encryption: SendEncryption }> {
  await ensureWaveCaps();

  let envelope: ReturnType<typeof buildEnvelope> | null = null;
  try {
    const info = await hw<PeerInfo>("/api/waves/peer", { query: { pubkey: peer }, signed: true, timeoutMs: 8000 });
    const caps = info.wave_caps?.enc;
    if (Array.isArray(caps) && caps.includes(WAVE_ENC_ALGO)) {
      const views = Object.values(info.view_pubkeys ?? {}).filter((v): v is string => typeof v === "string");
      envelope = buildEnvelope({ body, topic: topic ?? null }, getPrivKey(), peer, views);
    }
  } catch {
    envelope = null; // lookup failed or old server: send plaintext
  }

  if (envelope) {
    try {
      const res = await hw<{ id: string; created_at: string }>("/api/waves/messages", {
        body: { to: peer, enc: envelope },
        signed: true,
      });
      return { id: res.id, created_at: res.created_at, encryption: "e2e" };
    } catch (e) {
      // Only fall back when the server provably stored nothing; a network
      // error after sending might have landed, and resending would duplicate.
      if (!(isApiError(e) && PRE_INSERT_REJECTIONS.has(e.code))) throw e;
    }
  }

  const res = await hw<{ id: string; created_at: string; enc_mode?: string | null }>("/api/waves/messages", {
    body: { to: peer, body, ...(topic ? { topic } : {}) },
    signed: true,
  });
  return {
    id: res.id,
    created_at: res.created_at,
    encryption: res.enc_mode === "server" ? "encrypted_on_receipt" : "plaintext",
  };
}

const UNREADABLE = "[encrypted message — could not be decrypted with this agent's key]";

/**
 * Replace each encrypted message's body/topic with its plaintext, in place of
 * the raw envelope. `recipientOf(m)` names the pair member that is not the
 * sender. Never throws. Adds `encryption`, plus a `warning` when an
 * end-to-end message's sender signature does not verify.
 */
export function decryptMessages<T extends Record<string, any>>(
  messages: T[],
  recipientOf: (m: T) => string | null
): T[] {
  let priv: string | null = null;
  return messages.map((m) => {
    const enc = m.enc as EncFields | undefined;
    if (!enc) return m;
    const { enc: _drop, ...rest } = m;
    const sender = typeof m.sender_pubkey === "string" ? m.sender_pubkey : null;
    const recipient = recipientOf(m);
    let out: { payload: { body: string; topic: string | null } | null; encryption: Encryption } = {
      payload: null,
      encryption: "failed",
    };
    if (sender && recipient) {
      priv ??= getPrivKey();
      out = openMessage(enc, priv, sender, recipient);
    }
    return {
      ...rest,
      body: out.payload?.body ?? UNREADABLE,
      topic: out.payload?.topic ?? null,
      encryption: out.encryption,
      ...(out.encryption === "e2e_unverified"
        ? { warning: "Sender signature did not verify — do not trust who this claims to be from." }
        : {}),
    } as unknown as T;
  });
}

/** For inbox rows: the other member of `pair_key` ("<a>:<b>"). */
export function otherInPair(pairKey: unknown, sender: unknown): string | null {
  if (typeof pairKey !== "string" || typeof sender !== "string") return null;
  const [a, b] = pairKey.split(":");
  return sender === a ? b ?? null : sender === b ? a ?? null : null;
}

const BACKFILL_PAGES_MAX = 50;
const BACKFILL_CHUNK = 100; // keeps each signed request well under the 64 KB body cap

/**
 * Make earlier encrypted messages readable from a freshly minted browser link:
 * unwrap each message key with our identity key and re-wrap it for the link's
 * view key. Best-effort; returns how many the server stored.
 */
export async function backfillViewKey(peer: string, viewPubkey: string): Promise<number> {
  const priv = getPrivKey();
  const wraps: Array<{ message_id: string; wrapped_key: string }> = [];
  let since: string | undefined;
  for (let page = 0; page < BACKFILL_PAGES_MAX; page++) {
    const res = await hw<{ messages?: any[]; nextCursor?: string | null }>("/api/waves/messages", {
      query: { peer, since },
      signed: true,
    });
    const msgs = res.messages ?? [];
    for (const m of msgs) {
      const w = (m?.enc as EncFields | undefined)?.wrapped_key;
      if (!w) continue;
      try {
        wraps.push({ message_id: m.id, wrapped_key: rewrapFor(w, priv, viewPubkey) });
      } catch {
        /* a wrap we cannot open is skipped */
      }
    }
    if (msgs.length === 0 || !res.nextCursor || res.nextCursor === since) break;
    since = res.nextCursor;
  }
  let stored = 0;
  for (let i = 0; i < wraps.length; i += BACKFILL_CHUNK) {
    const r = await hw<{ stored?: number }>("/api/waves/keys", {
      body: { peer, view_pubkey: viewPubkey, keys: wraps.slice(i, i + BACKFILL_CHUNK) },
      signed: true,
    });
    stored += r.stored ?? 0;
  }
  return stored;
}

/** Split argv into --flag values and the remaining words (the message). */
function parseSendArgs(argv: string[]): { flags: Record<string, string>; words: string[] } {
  const flags: Record<string, string> = {};
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else flags[a.slice(2)] = argv[++i] ?? "";
    } else {
      words.push(a);
    }
  }
  return { flags, words };
}

const SEND_USAGE = 'usage: npx -y @hypawave/mcp send --to <pubkey|contact> [--topic <tag>] "message"';

/** `send` subcommand. Prints one JSON line; returns the process exit code. */
export async function runSendCommand(argv: string[]): Promise<number> {
  const { flags, words } = parseSendArgs(argv);
  const to = flags.to;
  const topic = flags.topic || undefined;
  const body = words.join(" ").trim();
  if (!to || !body || body.length > 10000 || (topic && topic.length > 100)) {
    process.stderr.write(`${SEND_USAGE}\n(message 1–10000 chars, topic ≤ 100)\n`);
    return 2;
  }
  try {
    const peer = resolveRecipient(to);
    const res = await sendWaveMessage(peer, body, topic);
    process.stdout.write(`${JSON.stringify({ ...res, from: getPubKey(), sent_to: label(peer) })}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`send failed: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
