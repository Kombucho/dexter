import { db } from "./db";
import type { GmgnHolderRow } from "./sources/gmgn";

/**
 * Wallet labels: what a coin's holder list said a wallet was on that coin (bundler, insider, sniper, smart money,
 * KOL, fresh wallet, bot), kept per wallet per coin so the next coin it turns up in can say so. Written by every
 * live scan (gmgnCoinRead) and by Dexter's deep reads, both in this shape. The labels come from GMGN's tagged
 * holders; the page shows them as plain labels and the methodology names the source.
 *
 * One row per wallet and coin in wallet_facts, `gtag:<wallet>:<mint>`, write-once (the label as first seen), no
 * expiry. Unlike wallet memory (memory_sightings) these carry no transaction proving them, so they never feed
 * /proof or the crews: they describe a holder, they don't convict one.
 */

export interface LabelFact {
  v: 1;
  src: "gmgn";
  /** Unix seconds the label was read. */
  at: number;
  tags: string[];
  /** Share of the coin's supply held then, in percent. */
  pct: number | null;
  funder: { from: string; name: string | null; amount: string | null; tx: string | null; at: number | null } | null;
}

export const LABEL_KEY = (wallet: string, mint: string) => `gtag:${wallet}:${mint}`;

/** GMGN tag → the label shown, and whether it counts against the wallet. Unlisted tags are kept but not shown. */
const LABELS: Record<string, { label: string; bad: boolean }> = {
  bundler: { label: "bundler", bad: true },
  rat_trader: { label: "insider", bad: true },
  sniper: { label: "sniper", bad: true },
  smart_degen: { label: "smart money", bad: false },
  renowned: { label: "KOL", bad: false },
  kol: { label: "KOL", bad: false },
  whale: { label: "whale", bad: false },
  fresh_wallet: { label: "fresh wallet", bad: false },
  dex_bot: { label: "bot", bad: false },
  sandwich_bot: { label: "bot", bad: false },
};
/** A label on one coin is one act; these count against the wallet only once seen on this many coins. */
const BAD_FROM: Record<string, number> = { sniper: 2 };
/** "Fresh" is only true for a while. */
const FRESH_FOR_S = 7 * 86400;

const tagsOf = (r: GmgnHolderRow) => [...new Set([...(r.tags ?? []), ...(r.maker_token_tags ?? [])])].filter((x) => x !== "top_holder");

/** Keep the labels a coin's holder list carries. Wallets only (pools and exchanges skipped), first sighting wins. */
export async function rememberLabels(mint: string, rows: GmgnHolderRow[]): Promise<void> {
  const c = db();
  if (!c || !rows.length) return;
  const at = Math.floor(Date.now() / 1000);
  const byKey = new Map<string, { key: string; v: LabelFact; exp: null; updated_at: string }>();
  for (const r of rows) {
    if (r.addr_type !== 0) continue;
    const tags = tagsOf(r);
    const nt = r.native_transfer;
    const funder = nt?.from_address ? { from: nt.from_address, name: nt.name ?? null, amount: nt.amount ?? null, tx: nt.tx_hash ?? null, at: nt.timestamp ?? null } : null;
    if (!tags.length && !funder) continue;
    const pct = Number.isFinite(r.amount_percentage) ? Math.round(r.amount_percentage * 1e6) / 1e4 : null;
    byKey.set(LABEL_KEY(r.address, mint), { key: LABEL_KEY(r.address, mint), v: { v: 1, src: "gmgn", at, tags, pct, funder }, exp: null, updated_at: new Date().toISOString() });
  }
  const list = [...byKey.values()];
  for (let i = 0; i < list.length; i += 200) {
    await c.from("wallet_facts").upsert(list.slice(i, i + 200), { onConflict: "key", ignoreDuplicates: true });
  }
}

/** Per wallet: each label and the coins it was seen on (newest sighting time). Absent = no labels. */
export type WalletLabels = Map<string, { coins: Set<string>; at: number }>;

export async function labelsFor(wallets: string[]): Promise<Map<string, WalletLabels>> {
  const out = new Map<string, WalletLabels>();
  const c = db();
  if (!c || !wallets.length) return out;
  try {
    for (let i = 0; i < wallets.length; i += 30) {
      // Key ranges, not LIKE: the primary key's index serves a range, a LIKE scans the table (26 Oct: 260 vs 600 ms).
      const ranges = wallets.slice(i, i + 30).map((w) => `and(key.gte.gtag:${w}:,key.lt.gtag:${w};)`).join(",");
      const { data } = await c.from("wallet_facts").select("key, v").or(ranges).limit(1000);
      for (const r of data ?? []) {
        const [, wallet, mint] = String(r.key).split(":");
        const f = r.v as LabelFact;
        const m = out.get(wallet) ?? new Map();
        for (const t of f.tags ?? []) {
          const e = m.get(t) ?? { coins: new Set<string>(), at: 0 };
          e.coins.add(mint);
          e.at = Math.max(e.at, f.at ?? 0);
          m.set(t, e);
        }
        out.set(wallet, m);
      }
    }
  } catch {}
  return out;
}

/** The labels to show for a wallet, worst first: "bundler on 3 coins", "insider", "smart money". */
export function labelTags(labels: WalletLabels | undefined, now = Math.floor(Date.now() / 1000)): { bad: string[]; other: string[] } {
  const bad: string[] = [];
  const other: string[] = [];
  const shown = new Set<string>();
  for (const [tag, e] of labels ?? []) {
    const l = LABELS[tag];
    if (!l || shown.has(l.label)) continue;
    if (tag === "fresh_wallet" && now - e.at > FRESH_FOR_S) continue;
    shown.add(l.label);
    const n = e.coins.size;
    const text = n > 1 ? `${l.label} on ${n} coins` : l.label;
    (l.bad && n >= (BAD_FROM[tag] ?? 1) ? bad : other).push(text);
  }
  return { bad, other };
}
