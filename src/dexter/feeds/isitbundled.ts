import { cache } from "../rpc";

/**
 * Is It Bundled? (isitbundled.com, Pedro 11 Oct: "it's crazy how good they're looking on chain"). Free API, no key,
 * 240 requests a minute per IP, up to 100 tokens or 100 wallets a request. What it adds that GMGN doesn't: the LAUNCH
 * forensics (share bundled in the first second, split creator / other bundles; made with Proxima, Sumo or uXento; how
 * the bundle wallets were funded: together within 5 minutes, through throwaway wallets, woken after 30+ days idle), the
 * dev's launches and bundled launches this week, and a wallet DB of every wallet caught bundling (roles on a token,
 * past bundled launches, realized PnL).
 *
 * Only pump.fun launches are scanned by default (Proxima and Sumo the moment they land, every other launch within
 * minutes); other tokens come back `unscanned` until someone checks them on the site.
 */
const BASE = "https://isitbundled.com/api/v1";

export type BundleToken = {
  mint: string; status: string | null; launchpad: string | null; madeWithProxima: boolean; proximaAfterLaunch: boolean; madeWithSumo: boolean; madeWithUxento: boolean | null;
  bundledPct: number | null; creatorBundlePct: number | null; otherBundlesPct: number | null; firstSecondPct: number | null; devBoughtPct: number | null; bundleWallets: number | null;
  dev: string | null; devLaunches7d: number | null; devBundled7d: number | null; fundedTogether: number | null; throwawayFunded: number | null; wokenWallets: number | null;
  estimate: boolean; risk: string | null; insidersHoldPct: number | null; flaggedHoldPct: number | null; reportAt: number | null; report: string;
};
export type BundleWallet = { query: string; address: string | null; known: boolean; roles: string[]; bundlerLaunches: number; proximaLaunches: number; sumoLaunches: number; snipedLaunches: number; lastSeen: number | null; pnlSol: number | null };

async function post<T>(route: string, body: unknown): Promise<T | null> {
  for (let a = 0; a < 2; a++) {
    const r = await fetch(`${BASE}/${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (r?.status === 429) { const j = (await r.json().catch(() => ({}))) as { retryAfter?: number }; await new Promise((res) => setTimeout(res, (num(j.retryAfter) || 5) * 1000)); continue; }
    if (!r?.ok) return null;
    return (await r.json().catch(() => null)) as T | null;
  }
  return null;
}
const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);

/** Launch forensics for up to 100 mints a call, cached 10 minutes (a report is refreshed every few hours). */
export async function bundleTokens(mints: string[]): Promise<Map<string, BundleToken>> {
  const out = new Map<string, BundleToken>(), miss: string[] = [];
  for (const m of mints) { const hit = await cache.get<BundleToken>(`isitbundled:token:${m}`); if (hit) out.set(m, hit); else miss.push(m); }
  for (let i = 0; i < miss.length; i += 100) {
    const j = await post<{ tokens?: BundleToken[] }>("tokens", { mints: miss.slice(i, i + 100) });
    for (const t of j?.tokens ?? []) if (t?.mint) { out.set(t.mint, t); await cache.set(`isitbundled:token:${t.mint}`, t, 600); }
  }
  return out;
}

/** What the wallet DB knows of these wallets, with their roles on `mint`. Up to 100 wallets a call. */
export async function bundleWallets(mint: string, wallets: string[]): Promise<BundleWallet[]> {
  const out: BundleWallet[] = [];
  for (let i = 0; i < wallets.length; i += 100) {
    const j = await post<{ wallets?: BundleWallet[] }>("wallets", { mint, wallets: wallets.slice(i, i + 100) });
    out.push(...(j?.wallets ?? []));
  }
  return out;
}

/** The launch-forensics fields a read carries (flat numbers, so the scorer can test each one against the drop). */
export function launchForensics(t: BundleToken | undefined) {
  if (!t || t.status === "unscanned") return null;
  return {
    status: t.status, launch_tool: t.madeWithProxima ? "proxima" : t.madeWithSumo ? "sumo" : t.madeWithUxento ? "uxento" : t.proximaAfterLaunch ? "proxima_after_launch" : null,
    // as numbers too, so the scorer can test each against the drop
    made_with_bundling_tool: t.madeWithProxima || t.madeWithSumo || t.proximaAfterLaunch ? 1 : 0, made_with_uxento: t.madeWithUxento ? 1 : 0,
    risk_level: ({ low: 1, medium: 2, high: 3, extreme: 4 } as Record<string, number>)[t.risk ?? ""] ?? null,
    bundled_pct: t.bundledPct, creator_bundle_pct: t.creatorBundlePct, other_bundles_pct: t.otherBundlesPct, first_second_pct: t.firstSecondPct, dev_bought_pct: t.devBoughtPct,
    bundle_wallets: t.bundleWallets, funded_together: t.fundedTogether, throwaway_funded: t.throwawayFunded, woken_wallets: t.wokenWallets,
    dev: t.dev, dev_launches_7d: t.devLaunches7d, dev_bundled_7d: t.devBundled7d,
    risk: t.risk, insiders_hold_pct: t.insidersHoldPct, flagged_hold_pct: t.flaggedHoldPct, report: t.report,
  };
}

/** The top holders the wallet DB knows: how many and how much of the supply they hold, by role, and serial bundlers. */
export async function knownBundlersInTop(mint: string, top: { address?: string; amount_percentage?: number | string }[]) {
  const addrs = top.map((h) => String(h.address ?? "")).filter(Boolean);
  if (!addrs.length) return null;
  const share = new Map(top.map((h) => [String(h.address), Number(h.amount_percentage ?? 0) * 100]));
  const known = (await bundleWallets(mint, addrs)).filter((w) => w.known && w.address);
  const byRole: Record<string, { wallets: number; hold_pct: number }> = {};
  for (const w of known) for (const r of w.roles) { const b = (byRole[r] ??= { wallets: 0, hold_pct: 0 }); b.wallets++; b.hold_pct = +(b.hold_pct + (share.get(w.address!) ?? 0)).toFixed(2); }
  const serial = known.filter((w) => w.bundlerLaunches >= 3);
  return {
    known_wallets_in_top100: known.length, by_role_on_this_coin: byRole,
    serial_bundlers_in_top100: serial.length, serial_bundlers_hold_pct: +serial.reduce((a, w) => a + (share.get(w.address!) ?? 0), 0).toFixed(2),
    serial_bundlers_pnl_sol: +serial.reduce((a, w) => a + num(w.pnlSol), 0).toFixed(1),
  };
}
