import { listCorpus, readCorpus } from "./corpus";
import { FactCache } from "./fact-cache";
import { INFRA_OWNERS } from "./constants";
import type { WalletRegistry } from "./engine/coin";
import { GRADE_TITLES } from "./scoring.config";
import { SolanaRpc } from "./sources/solana";

/**
 * Shared server-side singletons for the live engine surfaces (coin scan page + API routes).
 *
 * The registry is every identity we can attach to a holder wallet before scanning anything:
 * seed handles + any v3 grade already computed into validation/. Built once per process —
 * the corpus only changes on a re-score, which is a redeploy.
 */

let _registry: WalletRegistry | null = null;

export function walletRegistry(): WalletRegistry {
  if (_registry) return _registry;
  const reg: WalletRegistry = new Map();
  try {
    const kols = JSON.parse(readCorpus("seed", "kols.json"));
    for (const k of kols)
      reg.set(k.wallet_address, {
        handle: k.handle ?? null,
        verified: !!k.verified,
        source_url: k.source_url ?? null,
        grade: null,
        title: null,
      });
  } catch {}
  try {
    // pump.fun accounts with an X handle linked through pump.fun's X sign-in (scripts/harvest-pump-x.ts).
    // The seed's sourced entries win; these only name wallets we had nothing on.
    const { accounts } = JSON.parse(readCorpus("seed", "pump_x.json")) as { accounts: Array<{ username: string | null; x_username: string; svm: string | null; evm: string | null }> };
    for (const a of accounts)
      for (const w of [a.svm, a.evm])
        if (w && !reg.has(w))
          reg.set(w, { handle: a.x_username, verified: false, source_url: `https://pump.fun/profile/${a.username ?? w}`, grade: null, title: null });
  } catch {}
  try {
    // Wallets whose owner bound an X account to them on GMGN (scripts/harvest-gmgn-x.ts, GMGN's OpenAPI). Same footing
    // as pump_x: declared by the owner, never guessed; only names wallets nothing above named.
    const { links } = JSON.parse(readCorpus("seed", "gmgn_x.json")) as { links: Record<string, { x: string }> };
    for (const [w, l] of Object.entries(links))
      if (!reg.has(w)) reg.set(w, { handle: l.x, verified: false, source_url: `https://gmgn.ai/sol/address/${w}`, grade: null, title: null });
  } catch {}
  try {
    // KOLlector's pump.fun wallets for our handles (scripts/import-kollector.ts): side wallets of callers we know.
    // Only the pump.fun-stated ones, the same proof as pump_x.json; its Fomo wallets live in fomo_traders.json.
    const { accounts } = JSON.parse(readCorpus("seed", "kollector.json")) as { accounts: Record<string, Array<{ x_handle?: string; platform: string; address: string; x_link: string | null; profile_url: string | null }>> };
    for (const [handle, wallets] of Object.entries(accounts))
      for (const w of wallets)
        if (w.platform === "pump" && w.x_link === "pump_stated" && !reg.has(w.address))
          reg.set(w.address, { handle: w.x_handle ?? handle, verified: false, source_url: w.profile_url ?? `https://dethective.com/kollector/?q=${handle}`, grade: null, title: null });
  } catch {}
  try {
    for (const f of listCorpus("validation")) {
      try {
        const r = JSON.parse(readCorpus("validation", f));
        const grade = r.trust?.grade ?? r.score?.grade ?? null;
        if (!grade) continue;
        const title = GRADE_TITLES[grade as keyof typeof GRADE_TITLES]; // derive from grade; stored string may be a stale taxonomy
        const entry = reg.get(r.wallet);
        if (entry) {
          entry.grade = grade;
          entry.title = title;
        } else {
          // A scored wallet that fell out of the seed still deserves its grade on holder lists.
          reg.set(r.wallet, { handle: r.handle ?? null, verified: false, source_url: null, grade, title });
        }
      } catch {}
    }
  } catch {}
  _registry = reg;
  return reg;
}

let _excludedFunders: Set<string> | null = null;

/**
 * Funders that never make a holder a Sybil suspect: infra (burn/AMM) plus curated CEX hot wallets.
 * A shared-funder cluster pointing at one of these is a crowd of strangers who all cashed out of the
 * same exchange, not a coordinated bundle. Built once per process from seed/cex_funders.json.
 */
export function excludedFunders(): Set<string> {
  if (_excludedFunders) return _excludedFunders;
  const set = new Set<string>(INFRA_OWNERS);
  try {
    const raw = JSON.parse(readCorpus("seed", "cex_funders.json"));
    for (const f of raw.funders ?? []) if (f.address) set.add(f.address);
  } catch {}
  _excludedFunders = set;
  return set;
}

/**
 * One process-wide cache + RPC client, so every live surface shares rate limits and warm entries.
 * Next's dev bundler can evaluate this module more than once (the page and a route handler each get a
 * copy). A module-level `new` would split them, and the coin share image and Jev's Read would miss the
 * scan the page just stored. The global keeps a single cache for the process.
 */
const processSingletons = globalThis as typeof globalThis & {
  __karmaServerCache?: FactCache;
  __karmaServerRpc?: SolanaRpc;
};
export const serverCache = (processSingletons.__karmaServerCache ??= new FactCache());
export const serverRpc = (processSingletons.__karmaServerRpc ??= SolanaRpc.fromEnv(serverCache));
