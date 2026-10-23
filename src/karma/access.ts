import { createHash, createHmac, createPublicKey, timingSafeEqual, verify } from "node:crypto";
import { getBase58Encoder } from "@solana/kit";
import { db } from "./db";
import { BOT_FREE_DAILY, HOLDER_USD, creditsOf, karmaHoldingUsd, spendCredit } from "./credits";
import { serverCache } from "./registry";

/**
 * The gate on coin reads and live wallet scoring.
 *
 * Caller cards, the board and /proof stay open to everyone: they're what gets shared. A coin read:
 *   · $KARMA holders    → every stored scan free (HOLDER_USD+ held by the signed-in wallet or the API key's wallet)
 *   · everyone          → FREE_DAILY coin reads a day per IP (stored or fresh), bots BOT_FREE_DAILY per family or IP
 *   · then              → one credit each, credits bought with $KARMA (lib/karma/credits.ts)
 *   · owner wallets     → unlimited (KARMA_OWNER_WALLETS)
 * A fresh scan, holder or not, is free-allowance-then-credits. Reopening a coin already paid for today is free.
 *
 * The wallet session is an HMAC'd cookie set by signing a message (no transaction). Daily free counters live in
 * Supabase (scan_usage); if the table is missing they fall back to per-instance memory.
 *
 * Master switch: KARMA_GATE=on enforces it. Off, everything stays free, but reads are still counted.
 */

const GATE_ON = process.env.KARMA_GATE === "on";

const num = (v: string | undefined, d: number) => (Number.isFinite(Number(v)) && v !== undefined && v !== "" ? Number(v) : d);

export const FREE_DAILY = num(process.env.KARMA_FREE_DAILY, 2);

const OWNERS = new Set((process.env.KARMA_OWNER_WALLETS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
export const SESSION_COOKIE = "karma_w";
export const SESSION_DAYS = 30;

export interface Access {
  wallet: string | null;
  /** How a fresh scan would be paid for right now. */
  tier: "owner" | "free" | "credit" | "out";
  /** The wallet holds HOLDER_USD+ of $KARMA: stored scans are free to read. */
  holder: boolean;
  holdingUsd: number | null;
  /** Free fresh scans a day (Infinity for the owner). */
  daily: number;
  /** Free fresh scans used today by this IP. */
  used: number;
  /** Paid scans left on the wallet (signed in or by API key). */
  credits: number;
  /** The free-counter subject: ip:<ip> for people, bot:<family> or script:<ip> for machines. */
  subject: string;
}

// ── session cookie ───────────────────────────────────────────────────────────────────────────────

function secret(): string {
  const s = process.env.KARMA_SESSION_SECRET;
  if (s) return s;
  // Derived fallback so prod works before the dedicated secret is set; never a constant in code.
  return createHash("sha256").update(`karma-session:${process.env.SUPABASE_SECRET_KEY ?? ""}:${process.env.HELIUS_API_KEY ?? "dev"}`).digest("hex");
}

const mac = (payload: string) => createHmac("sha256", secret()).update(payload).digest("base64url");

export function signSession(wallet: string): string {
  const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  return `${wallet}.${exp}.${mac(`${wallet}.${exp}`)}`;
}

/** The wallet a cookie proves, or null if absent, forged or expired. */
export function readSession(value: string | undefined): string | null {
  if (!value) return null;
  const [wallet, exp, sig] = value.split(".");
  if (!wallet || !exp || !sig) return null;
  const want = Buffer.from(mac(`${wallet}.${exp}`));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  return Number(exp) > Date.now() / 1000 ? wallet : null;
}

// ── sign-in message ──────────────────────────────────────────────────────────────────────────────

export function signInMessage(wallet: string, host: string, issuedAt: string): string {
  return `Karma: sign in to unlock coin scans.\nNo transaction, no fees.\n\nWallet: ${wallet}\nDomain: ${host}\nIssued: ${issuedAt}`;
}

// DER prefix that turns a raw 32-byte ed25519 key into an SPKI key Node can verify with.
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

/** True when `signature` (base64) is `wallet`'s ed25519 signature over `message`. */
export function verifyWalletSignature(wallet: string, message: string, signatureB64: string): boolean {
  try {
    const pub = Buffer.from(getBase58Encoder().encode(wallet));
    if (pub.length !== 32) return false;
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI, pub]), format: "der", type: "spki" });
    return verify(null, Buffer.from(message, "utf8"), key, Buffer.from(signatureB64, "base64"));
  } catch {
    return false;
  }
}

// ── daily counters ───────────────────────────────────────────────────────────────────────────────

const today = () => new Date().toISOString().slice(0, 10);
const memUsage = new Map<string, number>();

async function usedToday(subject: string): Promise<number> {
  const c = db();
  if (c) {
    const { data, error } = await c.from("scan_usage").select("count").eq("subject", subject).eq("day", today()).maybeSingle();
    if (!error) return (data?.count as number | undefined) ?? 0;
  }
  return memUsage.get(`${today()}:${subject}`) ?? 0;
}

/** Charges one fresh scan: the IP's free allowance first, then a credit. The owner is never charged. */
export async function recordFreshScan(access: Access): Promise<void> {
  if (access.tier === "owner") return;
  if (access.tier === "credit" && access.wallet) return spendCredit(access.wallet);
  const c = db();
  if (c) {
    const { error } = await c.rpc("bump_scan_usage", { p_subject: access.subject, p_day: today() });
    if (!error) return;
  }
  const k = `${today()}:${access.subject}`;
  if (memUsage.size > 20000) memUsage.clear();
  memUsage.set(k, (memUsage.get(k) ?? 0) + 1);
}

// ── the decision ─────────────────────────────────────────────────────────────────────────────────

export function clientIp(h: Headers): string {
  return (h.get("x-forwarded-for") ?? "local").split(",")[0].trim();
}

/**
 * Who's asking and what they may do now. `keyWallet` is the wallet behind an API key, when the request carried one.
 * Cheap: one cookie check, one counter read, at most one balance read.
 */
export async function resolveAccess(sessionCookie: string | undefined, ip: string, keyWallet: string | null = null, bot: string | null = null): Promise<Access> {
  const wallet = keyWallet ?? readSession(sessionCookie);
  if (wallet && OWNERS.has(wallet)) return { wallet, tier: "owner", holder: true, holdingUsd: null, daily: Infinity, used: 0, credits: 0, subject: `ip:${ip}` };
  // Machines (crawlers by family, scripts by IP) get their own allowance; people get theirs per IP. An API key is
  // paid use from the first call.
  const subject = bot ?? `ip:${ip}`;
  const daily = bot ? BOT_FREE_DAILY : FREE_DAILY;
  const used = keyWallet ? daily : await usedToday(subject);
  const [credits, holdingUsd] = wallet ? await Promise.all([creditsOf(wallet), karmaHoldingUsd(wallet)]) : [0, null];
  const tier = used < daily ? "free" : credits > 0 ? "credit" : "out";
  return { wallet, tier, holder: !!wallet && holdingUsd !== null && holdingUsd >= HOLDER_USD, holdingUsd, daily, used, credits, subject };
}

/** How reading `mint` would be paid for: a stored scan is free for holders; anything else, the free allowance then credits. */
export function readDecision(a: Access, fresh: boolean): "owner" | "holder" | "free" | "credit" | "out" {
  if (a.tier === "owner") return "owner";
  if (!fresh && a.holder) return "holder";
  return a.tier;
}

/** A paying request: the owner, a $KARMA holder, or one spending a credit. Only these get the paid data plans. */
export const isPaying = (a: Access | null | undefined): boolean => !!a && (a.tier === "owner" || a.tier === "credit" || a.holder);

const readKey = (a: Access, mint: string) => `read:${a.subject}:${mint}:${today()}`;

/**
 * Whether this visitor already paid for `mint` today. Memory first, then the store: the coin page's own panels
 * (/now, /holders, /flow) can land on another server instance than the page did, and must not charge twice.
 */
async function paidToday(a: Access, mint: string): Promise<boolean> {
  const k = readKey(a, mint);
  if ((await serverCache.get(k)) !== undefined) return true;
  const c = db();
  if (!c) return false;
  const { data } = await c.from("wallet_facts").select("key").eq("key", k).maybeSingle();
  if (data) await serverCache.set(k, 1, 3600);
  return !!data;
}

/** True when this visitor may read `mint` now (already paid today, or affordable). */
export async function canRead(a: Access, mint: string, fresh: boolean): Promise<boolean> {
  if (!GATE_ON) return true;
  if (await paidToday(a, mint)) return true;
  return readDecision(a, fresh) !== "out";
}

/** Charges one read of `mint` (free allowance, then a credit); a coin already paid for today is not charged again. */
export async function chargeRead(a: Access, mint: string, fresh: boolean): Promise<void> {
  if (await paidToday(a, mint)) return;
  const d = readDecision(a, fresh);
  // Owners and holders are re-checked on every read; a pass written for them would open the coin to anyone else on
  // the same IP for the day.
  if (d !== "free" && d !== "credit") return;
  await recordFreshScan(a);
  const k = readKey(a, mint);
  await serverCache.set(k, 1, 86400);
  const c = db();
  if (c) await c.from("wallet_facts").upsert({ key: k, v: { d }, exp: new Date(Date.now() + 2 * 86400_000).toISOString(), updated_at: new Date().toISOString() }, { onConflict: "key" });
}

export const canFreshScan = (a: Access) => !GATE_ON || a.tier !== "out";
export const gateOn = () => GATE_ON;
