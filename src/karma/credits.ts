import { createHash, randomBytes } from "node:crypto";
import { db } from "./db";
import { fetchJson } from "./http";
import { serverCache, serverRpc } from "./registry";

/**
 * Scan credits, paid in $KARMA. A wallet sends $KARMA to the treasury; Karma reads the transfer off the chain and
 * credits the sender at CREDIT_USD a fresh scan, priced at claim time. Each transfer is claimed once. Credits pay
 * for fresh scans past the free daily allowance, on the site (signed-in wallet) and on the API (key).
 *
 * Rows live in wallet_facts: `credits:<wallet>` (balance), `paid:<signature>` (a claimed transfer, never reused),
 * `apikey:<sha256 of the key>` (the wallet a key spends from). No expiry.
 */

export const CREDIT_USD = Number(process.env.KARMA_CREDIT_USD ?? 0.05);
export const TREASURY = process.env.KARMA_TREASURY ?? "";
const MINT = process.env.NEXT_PUBLIC_KARMA_MINT ?? "";

interface Balance { wallet: string; credits: number; bought: number; spent: number }

async function get<T>(key: string): Promise<T | null> {
  const c = db();
  if (!c) return null;
  const { data, error } = await c.from("wallet_facts").select("v").eq("key", key).maybeSingle();
  if (error) throw new Error(`credits read failed: ${error.message}`);
  return (data?.v as T | undefined) ?? null;
}

async function put(key: string, v: unknown): Promise<void> {
  const c = db();
  if (!c) throw new Error("credits: no store configured");
  const { error } = await c.from("wallet_facts").upsert({ key, v, exp: null, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) throw new Error(`credits write failed: ${error.message}`);
}

/** Writes `key` only if it doesn't exist yet. False when another writer got there first. */
async function lock(key: string, v: unknown): Promise<boolean> {
  const c = db();
  if (!c) throw new Error("credits: no store configured");
  const { error } = await c.from("wallet_facts").insert({ key, v, exp: null, updated_at: new Date().toISOString() });
  if (!error) return true;
  if (error.code === "23505") return false; // unique violation: already claimed
  throw new Error(`credits write failed: ${error.message}`);
}

export async function creditsOf(wallet: string): Promise<number> {
  return (await get<Balance>(`credits:${wallet}`).catch(() => null))?.credits ?? 0;
}

async function add(wallet: string, n: number): Promise<number> {
  const b = (await get<Balance>(`credits:${wallet}`)) ?? { wallet, credits: 0, bought: 0, spent: 0 };
  const next = { ...b, credits: b.credits + n, bought: b.bought + Math.max(0, n), spent: b.spent + Math.max(0, -n) };
  await put(`credits:${wallet}`, next);
  return next.credits;
}

/**
 * Promo codes: free credits for the first `wallets` signed-in wallets that enter the code, once per wallet. The cap is
 * held by numbered slot rows (`promoslot:<CODE>:<n>`, n < wallets): inserting one is atomic, so two claims racing for
 * the last slot can't both win. `promo:<CODE>:<wallet>` marks a wallet that claimed. Sign-in proves the wallet.
 */
export const PROMOS: Record<string, { credits: number; wallets: number }> = {
  KARMA50: { credits: 50, wallets: 200 },
};

export async function claimPromo(wallet: string, input: string): Promise<{ credits: number; added: number; left: number }> {
  const code = input.trim().toUpperCase();
  const promo = PROMOS[code];
  if (!promo) throw new PromoError("that code doesn't exist");
  const c = db();
  if (!c) throw new Error("credits: no store configured");
  if (await get(`promo:${code}:${wallet}`)) throw new PromoError("this wallet already claimed that code");
  const { count } = await c.from("wallet_facts").select("key", { count: "exact", head: true }).like("key", `promoslot:${code}:%`);
  let slot = -1;
  for (let n = count ?? 0; n < promo.wallets; n++) {
    if (await lock(`promoslot:${code}:${n}`, { wallet, at: Date.now() })) { slot = n; break; }
  }
  if (slot < 0) throw new PromoError(`all ${promo.wallets} spots for that code are taken`);
  if (!(await lock(`promo:${code}:${wallet}`, { slot, credits: promo.credits, at: Date.now() }))) {
    await c.from("wallet_facts").delete().eq("key", `promoslot:${code}:${slot}`);
    throw new PromoError("this wallet already claimed that code");
  }
  const b = (await get<Balance & { gifted?: number }>(`credits:${wallet}`)) ?? { wallet, credits: 0, bought: 0, spent: 0 };
  await put(`credits:${wallet}`, { ...b, credits: b.credits + promo.credits, gifted: (b.gifted ?? 0) + promo.credits });
  return { credits: b.credits + promo.credits, added: promo.credits, left: promo.wallets - slot - 1 };
}

/** A refusal the person should read (bad code, already claimed, none left), not a server failure. */
export class PromoError extends Error {}

/** One fresh scan paid. Best effort: a failed write lets the scan through rather than failing it. */
export async function spendCredit(wallet: string): Promise<void> {
  await add(wallet, -1).catch(() => undefined);
}

/** USD per whole $KARMA: pump.fun's own market cap over supply (the bonding curve has no DEX pair), DexScreener after. */
export async function karmaPriceUsd(): Promise<number | null> {
  if (!MINT) return null;
  const key = `karma_px:${MINT}`;
  const hit = await serverCache.get<number>(key);
  if (hit !== undefined) return hit;
  let px: number | null = null;
  try {
    const d = await fetchJson<{ usd_market_cap?: number; total_supply?: number }>(`https://frontend-api-v3.pump.fun/coins-v2/${MINT}`, {}, { retries: 2, timeoutMs: 6000 });
    if (d.usd_market_cap && d.total_supply) px = d.usd_market_cap / (d.total_supply / 1e6);
  } catch {}
  if (!px) {
    try {
      const pairs = await fetchJson<{ priceUsd?: string; liquidity?: { usd?: number } }[]>(`https://api.dexscreener.com/token-pairs/v1/solana/${MINT}`, {}, { retries: 2, timeoutMs: 5000 });
      const best = [...(pairs ?? [])].sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
      px = best?.priceUsd ? Number(best.priceUsd) : null;
    } catch {}
  }
  if (px && px > 0) await serverCache.set(key, px, 300);
  return px && px > 0 ? px : null;
}

/** $KARMA held, in USD, that makes a wallet a holder: holders read every stored coin scan free. */
export const HOLDER_USD = Number(process.env.KARMA_HOLDER_USD ?? 5);

/** USD value of the $KARMA a wallet holds (all token accounts, both token programs). Cached 5 min. Null when unknown. */
export async function karmaHoldingUsd(wallet: string): Promise<number | null> {
  if (!MINT) return null;
  const key = `karma_hold:${wallet}`;
  const hit = await serverCache.get<number | null>(key);
  if (hit !== undefined) return hit;
  let usd: number | null = null;
  try {
    const [res, price] = await Promise.all([
      serverRpc.call<{ value: { account: { data: { parsed: { info: { tokenAmount: { uiAmount: number | null } } } } } }[] }>("getTokenAccountsByOwner", [wallet, { mint: MINT }, { encoding: "jsonParsed" }]),
      karmaPriceUsd(),
    ]);
    const bal = res.value.reduce((a, x) => a + (x.account.data.parsed.info.tokenAmount.uiAmount ?? 0), 0);
    usd = price === null ? null : bal * price;
  } catch {}
  await serverCache.set(key, usd, 300);
  return usd;
}

interface TokenBal { owner?: string; mint: string; uiTokenAmount: { uiAmount: number | null } }
interface ParsedTx {
  meta: { err: unknown; preTokenBalances?: TokenBal[]; postTokenBalances?: TokenBal[] } | null;
  blockTime: number | null;
  transaction?: { message?: { accountKeys?: Array<{ pubkey: string; signer: boolean }> } };
}

/** How far back a claim looks: payments older than this need a hand fix. */
const CLAIM_DAYS = 30;

/** Every incoming $KARMA transfer is read once: sender and amount, or null sender when it isn't a payment. */
interface Transfer { from: string | null; karma: number; at: number | null }

async function rows<T>(keys: string[]): Promise<Map<string, T>> {
  const out = new Map<string, T>();
  const c = db();
  if (!c) return out;
  for (let i = 0; i < keys.length; i += 150) {
    const { data, error } = await c.from("wallet_facts").select("key, v").in("key", keys.slice(i, i + 150));
    if (error) throw new Error(`credits read failed: ${error.message}`);
    for (const r of data ?? []) out.set(String(r.key), r.v as T);
  }
  return out;
}

/** The sender and size of one transfer into the treasury, read off the chain once and kept (`xfer:<sig>`). */
async function readTransfer(sig: string): Promise<Transfer | null> {
  const tx = await serverRpc.call<ParsedTx | null>("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]).catch(() => null);
  if (!tx?.meta) return null; // not visible yet: try on the next claim
  const sums = (xs: TokenBal[] | undefined) => {
    const m = new Map<string, number>();
    for (const b of xs ?? []) if (b.mint === MINT && b.owner) m.set(b.owner, (m.get(b.owner) ?? 0) + (b.uiTokenAmount.uiAmount ?? 0));
    return m;
  };
  const pre = sums(tx.meta.preTokenBalances), post = sums(tx.meta.postTokenBalances);
  const got = (post.get(TREASURY) ?? 0) - (pre.get(TREASURY) ?? 0);
  // The sender is the owner whose $KARMA fell the most; a failed or outgoing transaction is no payment.
  let from: string | null = null, sent = 0;
  for (const owner of new Set([...pre.keys(), ...post.keys()])) {
    const d = (pre.get(owner) ?? 0) - (post.get(owner) ?? 0);
    if (owner !== TREASURY && d > sent) { sent = d; from = owner; }
  }
  // A payment is signed by its sender. A buy or sell through pump.fun or a DEX moves $KARMA out of a pool nobody signs
  // as, so it never counts. (Not a program allowlist: Phantom adds its own guard program to every send.)
  const signed = !!from && (tx.transaction?.message?.accountKeys ?? []).some((k) => k.signer && k.pubkey === from);
  const t: Transfer = tx.meta.err || !signed || got <= 0 || !from ? { from: null, karma: 0, at: tx.blockTime } : { from, karma: Math.min(sent, got), at: tx.blockTime };
  await lock(`xfer:${sig}`, t).catch(() => false);
  return t;
}

/**
 * Credit every unclaimed $KARMA transfer from `wallet` to the treasury in the last CLAIM_DAYS. Transfers are read once
 * and remembered, so a claim costs one signature page per 1,000 payments plus a read of the ones nobody has seen.
 * Also says whether other wallets have unclaimed payments, for the "signed in with the wrong wallet" case.
 */
export async function claimPayments(wallet: string): Promise<{ claimed: Array<{ sig: string; karma: number; usd: number; credits: number }>; credits: number; price: number | null; elsewhere: string[] }> {
  if (!MINT || !TREASURY) throw new Error("payments aren't open yet");
  const price = await karmaPriceUsd();
  if (!price) throw new Error("couldn't price $KARMA right now, try again in a minute");
  // Transfers land on the treasury's token account, not its wallet address: read that account's history.
  const accts = await serverRpc.call<{ value: { pubkey: string }[] }>("getTokenAccountsByOwner", [TREASURY, { mint: MINT }, { encoding: "jsonParsed" }]);
  const since = Date.now() / 1000 - CLAIM_DAYS * 86400;
  const sigs: string[] = [];
  for (const { pubkey } of accts.value) {
    let before: string | undefined;
    for (let page = 0; page < 10; page++) {
      const batch = await serverRpc.call<{ signature: string; err: unknown; blockTime: number | null }[]>("getSignaturesForAddress", [pubkey, { limit: 1000, ...(before ? { before } : {}) }]);
      for (const x of batch) if (!x.err && (x.blockTime ?? Infinity) >= since) sigs.push(x.signature);
      if (batch.length < 1000 || (batch.at(-1)?.blockTime ?? Infinity) < since) break;
      before = batch.at(-1)!.signature;
    }
  }
  const [known, paid] = await Promise.all([rows<Transfer>(sigs.map((x) => `xfer:${x}`)), rows<unknown>(sigs.map((x) => `paid:${x}`))]);
  const claimed: Array<{ sig: string; karma: number; usd: number; credits: number }> = [];
  const elsewhere = new Set<string>();
  for (const sig of sigs) {
    if (paid.has(`paid:${sig}`)) continue;
    const t = known.get(`xfer:${sig}`) ?? (await readTransfer(sig));
    if (!t?.from) continue;
    if (t.from !== wallet) { elsewhere.add(t.from); continue; }
    const usd = t.karma * price;
    const credits = Math.floor(usd / CREDIT_USD);
    // Insert, never upsert: the row's primary key is the claim lock. Two claims racing on one transfer (a double
    // click, a script) both get here, and only the insert that lands first may credit.
    if (!(await lock(`paid:${sig}`, { wallet, karma: t.karma, usd, credits, price, at: t.at }))) continue;
    if (credits > 0) await add(wallet, credits);
    claimed.push({ sig, karma: t.karma, usd, credits });
  }
  return { claimed, credits: await creditsOf(wallet), price, elsewhere: [...elsewhere].slice(0, 5) };
}

const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

/** A new API key for `wallet` (shown once; only its hash is stored). `label` names it, e.g. an agent, for revoking. */
export async function issueApiKey(wallet: string, label: string | null = null): Promise<string> {
  const key = `karma_${randomBytes(24).toString("base64url")}`;
  await put(`apikey:${hashKey(key)}`, { wallet, label, created: new Date().toISOString() });
  return key;
}

/** The wallet an API key spends from, or null. */
export async function walletForKey(key: string | null | undefined): Promise<string | null> {
  if (!key || !key.startsWith("karma_")) return null;
  return (await get<{ wallet: string }>(`apikey:${hashKey(key)}`).catch(() => null))?.wallet ?? null;
}

/** The key a request carries: `Authorization: Bearer karma_…` or `x-karma-key`. */
export function keyFrom(h: Headers): string | null {
  const auth = h.get("authorization");
  if (auth?.startsWith("Bearer ")) return auth.slice(7).trim();
  return h.get("x-karma-key");
}

/** Crawlers and AI agents (Googlebot, GPTBot, ChatGPT-User, Claude-User, Perplexity…), by the name they send. */
export const CRAWLER = /googlebot|google-inspectiontool|bingbot|applebot|gptbot|oai-searchbot|chatgpt-user|claudebot|claude-user|claude-searchbot|anthropic|perplexity|bytespider|ccbot|duckduckbot|yandex|baiduspider|amazonbot|facebookexternalhit|meta-externalagent|twitterbot|slackbot|discordbot|telegrambot|whatsapp|ahrefsbot|semrushbot|mj12bot|petalbot|dotbot|[a-z-]*bot(?=\/)|crawler|spider/i;
/** Not a browser: curl, python, node, Go… */
export const isScript = (ua: string) => !/mozilla\//i.test(ua);
/** Free fresh scans a day for a crawler family or a script's IP, before the API pitch. */
export const BOT_FREE_DAILY = Number(process.env.KARMA_BOT_FREE_DAILY ?? 5);

/**
 * Who a machine is, for its free allowance: a crawler counts by family (Googlebot spreads over dozens of IPs, so per
 * IP would multiply its allowance), a script by IP. Null for a browser.
 */
export function botSubject(ua: string, ip: string): string | null {
  const m = ua.match(CRAWLER);
  if (m) return `bot:${m[0].toLowerCase()}`;
  return isScript(ua) ? `script:${ip}` : null;
}
