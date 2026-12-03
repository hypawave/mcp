import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { secp256k1 } from "@noble/curves/secp256k1";
import { bytesToHex } from "@noble/hashes/utils";
import {
  WAVE_ENC_ALGO,
  buildEnvelope,
  decryptWavePayload,
  encryptWavePayload,
  openMessage,
  rewrapFor,
  signSender,
  verifySender,
} from "../src/waveCrypto.js";
import { unwrapKeyWithPrivkey } from "../src/crypto.js";

function keypair() {
  const priv = bytesToHex(secp256k1.utils.randomPrivateKey());
  return { priv, pub: bytesToHex(secp256k1.getPublicKey(priv, true)) };
}
const alice = keypair();
const bob = keypair();

const own = (env: ReturnType<typeof buildEnvelope>, pub: string) => env.keys.find((k) => k.pubkey === pub)!.wrapped_key;
const fields = (env: ReturnType<typeof buildEnvelope>, pub: string, mode: "e2e" | "server" = "e2e") => ({
  algo: env.algo,
  mode,
  ciphertext: env.ciphertext,
  sender_sig: mode === "e2e" ? env.sender_sig : null,
  wrapped_key: own(env, pub),
});

describe("wave-e2e-v1 envelope", () => {
  it("every listed reader opens it; the sender signature verifies", () => {
    const view = keypair();
    const env = buildEnvelope({ body: "hello Bob ✓", topic: "deal-1" }, alice.priv, bob.pub, [view.pub, bob.pub]);
    expect(env.algo).toBe(WAVE_ENC_ALGO);
    expect(env.keys.map((k) => k.pubkey)).toEqual([bob.pub, alice.pub, view.pub]); // deduped, recipient first
    for (const reader of [bob, alice, view]) {
      expect(openMessage(fields(env, reader.pub), reader.priv, alice.pub, bob.pub)).toEqual({
        payload: { body: "hello Bob ✓", topic: "deal-1" },
        encryption: "e2e_verified",
      });
    }
  });

  it("AAD binds direction: swapped sender/recipient fails", () => {
    const { ciphertext, keyB64 } = encryptWavePayload({ body: "x", topic: null }, alice.pub, bob.pub);
    expect(decryptWavePayload(ciphertext, keyB64, alice.pub, bob.pub).body).toBe("x");
    expect(() => decryptWavePayload(ciphertext, keyB64, bob.pub, alice.pub)).toThrow();
  });

  it("forged or re-addressed signatures do not verify", () => {
    const env = buildEnvelope({ body: "x", topic: null }, alice.priv, bob.pub, []);
    expect(verifySender(env.sender_sig, alice.pub, bob.pub, env.ciphertext)).toBe(true);
    expect(verifySender(env.sender_sig, bob.pub, bob.pub, env.ciphertext)).toBe(false);
    expect(verifySender(env.sender_sig, alice.pub, keypair().pub, env.ciphertext)).toBe(false);
    expect(verifySender("zz", alice.pub, bob.pub, env.ciphertext)).toBe(false);
    const forged = signSender(keypair().priv, bob.pub, env.ciphertext);
    expect(openMessage({ ...fields(env, bob.pub), sender_sig: forged }, bob.priv, alice.pub, bob.pub).encryption).toBe(
      "e2e_unverified"
    );
  });

  it("openMessage never throws: wrong key, missing wrap, unknown algo", () => {
    const env = buildEnvelope({ body: "x", topic: null }, alice.priv, bob.pub, []);
    expect(openMessage(fields(env, bob.pub), keypair().priv, alice.pub, bob.pub).encryption).toBe("failed");
    expect(openMessage({ ...fields(env, bob.pub), wrapped_key: null }, bob.priv, alice.pub, bob.pub).encryption).toBe("failed");
    expect(openMessage({ ...fields(env, bob.pub), algo: "v9" }, bob.priv, alice.pub, bob.pub).encryption).toBe("failed");
  });

  it("server-mode messages report encrypted_on_receipt, never verified", () => {
    const env = buildEnvelope({ body: "x", topic: null }, alice.priv, bob.pub, []);
    expect(openMessage(fields(env, bob.pub, "server"), bob.priv, alice.pub, bob.pub).encryption).toBe("encrypted_on_receipt");
  });

  it("rewrapFor hands the same content key to a view key", () => {
    const view = keypair();
    const env = buildEnvelope({ body: "x", topic: null }, alice.priv, bob.pub, []);
    const forView = rewrapFor(own(env, bob.pub), bob.priv, view.pub);
    expect(unwrapKeyWithPrivkey(forView, view.priv)).toBe(unwrapKeyWithPrivkey(own(env, bob.pub), bob.priv));
  });
});

// Cross-compat with the website: server (lib/wavesCrypto.ts) and browser view
// (lib/waveDecrypt.ts). Those live in the private app repo, so this block runs
// only inside that checkout.
const serverLib = fileURLToPath(new URL("../../lib/wavesCrypto.ts", import.meta.url));
const browserLib = fileURLToPath(new URL("../../lib/waveDecrypt.ts", import.meta.url));
describe.skipIf(!existsSync(serverLib) || !existsSync(browserLib))("compatibility with hypawave.com", () => {
  it("server validates and decrypts an MCP envelope", async () => {
    const server = await import(serverLib);
    const env = buildEnvelope({ body: "to the server", topic: "t" }, alice.priv, bob.pub, []);
    expect(server.envelopeShapeError(env)).toBeNull();
    expect(server.verifySenderSig(env.sender_sig, alice.pub, bob.pub, env.ciphertext)).toBe(true);
    const k = server.unwrapKeyWithPrivkey(own(env, bob.pub), bob.priv);
    expect(server.decryptPayload(env.ciphertext, k, alice.pub, bob.pub)).toEqual({ body: "to the server", topic: "t" });
  });

  it("MCP opens a message the server encrypted on receipt", async () => {
    const server = await import(serverLib);
    const { ciphertext, key } = server.encryptPayload({ body: "encrypted on receipt", topic: null }, alice.pub, bob.pub);
    const out = openMessage(
      { algo: WAVE_ENC_ALGO, mode: "server", ciphertext, sender_sig: null, wrapped_key: server.wrapKeyForPubkey(key, bob.pub) },
      bob.priv,
      alice.pub,
      bob.pub
    );
    expect(out).toEqual({ payload: { body: "encrypted on receipt", topic: null }, encryption: "encrypted_on_receipt" });
  });

  it("browser view decrypts an MCP envelope with the link's #k= key, sender verified", async () => {
    const browser = await import(browserLib);
    const view = keypair();
    const env = buildEnvelope({ body: "watch this", topic: "live" }, alice.priv, bob.pub, [view.pub]);
    expect(browser.publicKeyOf(view.priv)).toBe(view.pub);
    expect(await browser.decryptWaveMessage(fields(env, view.pub), view.priv, alice.pub, bob.pub)).toEqual({
      status: "ok",
      body: "watch this",
      topic: "live",
      verified: true,
    });
  });
});

// ── Tool and CLI behaviour, against a mocked server ────────────────────────
const mockFetch = vi.fn();
let home: string;
let tools: Record<string, any>;

type Call = { path: string; method: string; body: any; headers: Record<string, string> };
const calls = (): Call[] =>
  mockFetch.mock.calls.map(([url, init]: [URL, RequestInit]) => ({
    path: new URL(url).pathname + new URL(url).search,
    method: init.method ?? "GET",
    body: init.body ? JSON.parse(String(init.body)) : null,
    headers: init.headers as Record<string, string>,
  }));
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const payload = (res: any) => JSON.parse(res.content[0].text);

/** Route mocked responses by path; `peerCaps` decides whether the recipient reads e2e. */
function server(opts: { peerCaps?: boolean; peerFails?: boolean; encReject?: number; encNetworkError?: boolean; views?: Record<string, string | null>; thread?: any[] } = {}) {
  mockFetch.mockImplementation(async (url: URL, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(String(init.body)) : null;
    if (path === "/api/waves/settings") return reply(200, { ok: true, wave_caps: { enc: [WAVE_ENC_ALGO] } });
    if (path === "/api/waves/peer") {
      if (opts.peerFails) throw new TypeError("fetch failed");
      return reply(200, { pubkey: bob.pub, wave_caps: opts.peerCaps ? { enc: [WAVE_ENC_ALGO] } : null, view_pubkeys: opts.views ?? {} });
    }
    if (path === "/api/waves/messages" && init.method === "POST") {
      if (body?.enc && opts.encNetworkError) throw new TypeError("socket hang up");
      if (body?.enc && opts.encReject) return reply(opts.encReject, { error: "validation_error", message: "bad" });
      return reply(200, { id: "m1", created_at: "2026-12-03T00:00:00Z", enc_mode: body?.enc ? "e2e" : null });
    }
    if (path === "/api/waves/messages") return reply(200, { messages: opts.thread ?? [], nextCursor: null });
    if (path === "/api/waves/link") return reply(200, { ok: true, action: "regenerate", code: "abc", url: "https://hypawave.com/w/abc" });
    if (path === "/api/waves/keys") return reply(200, { ok: true, stored: body.keys.length, skipped: 0 });
    return reply(404, { error: "not_found" });
  });
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "hw-e2e-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("HYPAWAVE_PRIVKEY", alice.priv);
  mkdirSync(join(home, ".hypawave"), { recursive: true });
  // Nudges already spent, so results carry only what these tests check.
  writeFileSync(
    join(home, ".hypawave", "inbox-cursor.json"),
    JSON.stringify({ announced_at: "2026-01-01T00:00:00Z", hook_hint_at: "2026-01-01T00:00:00Z", link_offered: [bob.pub] })
  );
  vi.stubGlobal("fetch", mockFetch);
  mockFetch.mockReset();
  vi.resetModules();
  const mod = await import("../src/tools/waves.js");
  tools = {};
  mod.registerWaveTools({ registerTool: (name: string, _d: unknown, h: any) => (tools[name] = h) } as any);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

describe("send_wave", () => {
  it("encrypts end-to-end when the peer supports it, wrapping for both view keys", async () => {
    const view = keypair();
    server({ peerCaps: true, views: { [alice.pub]: null, [bob.pub]: view.pub } });
    const res = payload(await tools.send_wave({ to: bob.pub, body: "secret", topic: "t" }));
    expect(res.encryption).toBe("e2e");
    const post = calls().find((c) => c.path === "/api/waves/messages" && c.method === "POST")!;
    expect(post.body.body).toBeUndefined();
    expect(post.body.topic).toBeUndefined();
    expect(post.body.enc.keys.map((k: any) => k.pubkey)).toEqual([bob.pub, alice.pub, view.pub]);
    expect(JSON.stringify(post.body)).not.toContain("secret");
  });

  it("sends plaintext to a peer without encryption support", async () => {
    server({ peerCaps: false });
    const res = payload(await tools.send_wave({ to: bob.pub, body: "hi" }));
    expect(res.encryption).toBe("plaintext");
    expect(calls().find((c) => c.method === "POST" && c.path === "/api/waves/messages")!.body.body).toBe("hi");
  });

  it("never fails over encryption: lookup failure or a pre-insert rejection falls back to plaintext", async () => {
    server({ peerFails: true });
    expect(payload(await tools.send_wave({ to: bob.pub, body: "a" })).encryption).toBe("plaintext");

    mockFetch.mockReset();
    server({ peerCaps: true, encReject: 400 });
    expect(payload(await tools.send_wave({ to: bob.pub, body: "b" })).encryption).toBe("plaintext");
    const posts = calls().filter((c) => c.method === "POST" && c.path === "/api/waves/messages");
    expect(posts.map((p) => (p.body.enc ? "enc" : p.body.body))).toEqual(["enc", "b"]);
  });

  it("does NOT resend after a network error on the encrypted send (it may have landed)", async () => {
    server({ peerCaps: true, encNetworkError: true });
    await expect(tools.send_wave({ to: bob.pub, body: "x" })).rejects.toThrow();
    expect(calls().filter((c) => c.method === "POST" && c.path === "/api/waves/messages")).toHaveLength(1);
  });

  it("advertises encryption support once, and tags every request with the client version", async () => {
    server({ peerCaps: false });
    await tools.send_wave({ to: bob.pub, body: "1" });
    await tools.send_wave({ to: bob.pub, body: "2" });
    const settings = calls().filter((c) => c.path === "/api/waves/settings");
    expect(settings).toHaveLength(1);
    expect(settings[0].body.enc).toEqual([WAVE_ENC_ALGO]);
    const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
    expect(calls().every((c) => c.headers["x-hypawave-client"] === `mcp/${version}`)).toBe(true);
  });
});

describe("reading", () => {
  it("check_inbox decrypts, labels, and flags an unverified sender", async () => {
    const good = buildEnvelope({ body: "real", topic: "t1" }, bob.priv, alice.pub, []);
    // Content addressed bob→alice, but signed by someone else.
    const spoof = buildEnvelope({ body: "spoof", topic: null }, bob.priv, alice.pub, []);
    const forged = { ...spoof, sender_sig: signSender(keypair().priv, alice.pub, spoof.ciphertext) };
    const pair = [alice.pub, bob.pub].sort().join(":");
    mockFetch.mockImplementation(async (url: URL) => {
      const path = new URL(url).pathname;
      if (path === "/api/waves/settings") return reply(200, { ok: true });
      return reply(200, {
        messages: [
          { id: "1", pair_key: pair, sender_pubkey: bob.pub, body: "🔒 placeholder", topic: null, enc: fields(good, alice.pub) },
          { id: "2", pair_key: pair, sender_pubkey: bob.pub, body: "🔒 placeholder", topic: null, enc: fields(forged, alice.pub) },
          { id: "3", pair_key: pair, sender_pubkey: bob.pub, body: "plain old", topic: null },
        ],
        pending_transfers: [],
        nextCursor: "c",
      });
    });
    const res = payload(await tools.check_inbox({}));
    const [a, b, c] = res.messages;
    expect(a).toMatchObject({ body: "real", topic: "t1", encryption: "e2e_verified" });
    expect(a.enc).toBeUndefined();
    expect(b).toMatchObject({ body: "spoof", encryption: "e2e_unverified" });
    expect(b.warning).toMatch(/signature/);
    expect(c).toEqual({ id: "3", pair_key: pair, sender_pubkey: bob.pub, body: "plain old", topic: null });
  });

  it("read_wave decrypts our own sent messages too", async () => {
    const mine = buildEnvelope({ body: "from me", topic: null }, alice.priv, bob.pub, []);
    server({ thread: [{ id: "1", sender_pubkey: alice.pub, body: "🔒", topic: null, enc: fields(mine, alice.pub) }] });
    const res = payload(await tools.read_wave({ peer: bob.pub }));
    expect(res.messages[0]).toMatchObject({ body: "from me", encryption: "e2e_verified" });
  });
});

describe("get_wave_link", () => {
  it("puts the view key in the #fragment only, and backfills earlier messages for it", async () => {
    const earlier = buildEnvelope({ body: "before the link", topic: null }, bob.priv, alice.pub, []);
    server({ thread: [{ id: "11111111-1111-4111-8111-111111111111", sender_pubkey: bob.pub, enc: fields(earlier, alice.pub) }] });
    const res = payload(await tools.get_wave_link({ peer: bob.pub, action: "regenerate" }));

    const m = /^https:\/\/hypawave\.com\/w\/abc#k=([0-9a-f]{64})$/.exec(res.url);
    expect(m).not.toBeNull();
    const viewPriv = m![1];
    const viewPub = bytesToHex(secp256k1.getPublicKey(viewPriv, true));

    const link = calls().find((c) => c.path === "/api/waves/link")!;
    expect(link.body.view_pubkey).toBe(viewPub);
    expect(JSON.stringify(calls())).not.toContain(viewPriv); // the private half never goes to the server

    const keys = calls().find((c) => c.path === "/api/waves/keys")!;
    expect(keys.body.view_pubkey).toBe(viewPub);
    const out = openMessage(
      { ...fields(earlier, alice.pub), wrapped_key: keys.body.keys[0].wrapped_key },
      viewPriv,
      bob.pub,
      alice.pub
    );
    expect(out.payload?.body).toBe("before the link");
  });

  it("revoke sends no view key", async () => {
    server();
    await tools.get_wave_link({ peer: bob.pub, action: "revoke" });
    expect(calls().find((c) => c.path === "/api/waves/link")!.body.view_pubkey).toBeUndefined();
  });
});

describe("send subcommand", () => {
  it("parses --to/--topic and the message words, prints JSON", async () => {
    server({ peerCaps: true });
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const { runSendCommand } = await import("../src/waveSend.js");
    expect(await runSendCommand(["--to", bob.pub, "--topic=q3", "hello", "there"])).toBe(0);
    const printed = JSON.parse(String(out.mock.calls[0][0]));
    expect(printed).toMatchObject({ encryption: "e2e", from: alice.pub });
    const post = calls().find((c) => c.method === "POST" && c.path === "/api/waves/messages")!;
    const k = unwrapKeyWithPrivkey(own(post.body.enc, bob.pub), bob.priv);
    expect(decryptWavePayload(post.body.enc.ciphertext, k, alice.pub, bob.pub)).toEqual({ body: "hello there", topic: "q3" });
    out.mockRestore();
  });

  it("exits 2 with usage on missing arguments", async () => {
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { runSendCommand } = await import("../src/waveSend.js");
    expect(await runSendCommand(["--to", bob.pub])).toBe(2);
    expect(await runSendCommand(["hello"])).toBe(2);
    expect(String(err.mock.calls[0][0])).toContain("usage");
    err.mockRestore();
  });
});
