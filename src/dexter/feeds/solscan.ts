import Browserbase from "@browserbasehq/sdk";
import { chromium, type Browser, type Page } from "playwright-core";
import { cache } from "../rpc";

/**
 * Solscan account labels ("Binance 2", "Relay: Solver", …) read through a Browserbase browser session.
 *
 * Why: a shared funder only means coordination if it isn't an exchange, bridge or market maker. Karma had to
 * learn that by hand (its "insider purse" F7p3dF was Relay's bridge solver). Solscan names these accounts.
 * Solscan's own API responses are obfuscated, but the rendered page states "Public name …" (verified
 * 27 Sep 2026 on Binance 2 and Relay: Solver), so the page is read, not the API.
 *
 * Use sparingly: only for funders that matter, one page at a time, cached forever (labels rarely change).
 * Solscan's terms likely restrict automated access; this is a low-volume lookup, not a crawler.
 */
let browser: Browser | null = null;
let page: Page | null = null;
let chain: Promise<unknown> = Promise.resolve();

async function ensurePage(): Promise<Page> {
  if (page && !page.isClosed()) return page;
  const bb = new Browserbase({ apiKey: process.env.BROWSERBASE_API_KEY! });
  const session = await bb.sessions.create({ projectId: process.env.BROWSERBASE_PROJECT_ID! });
  browser = await chromium.connectOverCDP(session.connectUrl);
  page = browser.contexts()[0].pages()[0] ?? (await browser.contexts()[0].newPage());
  return page;
}

export interface SolscanLabel {
  address: string;
  /** Solscan's public name, or null when the account is unlabeled. */
  name: string | null;
}

export function solscanLabel(address: string): Promise<SolscanLabel> {
  const job = chain.then(async () => {
    const key = `solscan:label:${address}`;
    const hit = await cache.get<SolscanLabel>(key);
    if (hit) return hit;
    const p = await ensurePage();
    await p.goto(`https://solscan.io/account/${address}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await p.waitForTimeout(5_000);
    const text = (await p.locator("body").innerText()).replace(/\s+/g, " ");
    const m = text.match(/Public name (.+?) (?:Owner|Account|Token|Stake|$)/);
    const title = await p.title();
    const fromTitle = title.includes(" | Account ") ? title.split(" | Account ")[0].trim() : null;
    const label: SolscanLabel = { address, name: m?.[1]?.trim() || fromTitle || null };
    await cache.set(key, label); // no TTL: labels are effectively permanent
    return label;
  });
  chain = job.catch(() => {});
  return job;
}

/** Service-like labels: exchanges, bridges, market makers, routers. A funder with one of these is not a purse. */
export const isServiceLabel = (name: string | null) =>
  !!name &&
  // A pump.fun username label ("WoodRapidToast on Pump.fun") is a CREATOR's wallet: a signal, never a service.
  !/on pump\.fun/i.test(name) &&
  /binance|coinbase|bybit|okx|kraken|kucoin|mexc|gate|bitget|htx|huobi|crypto\.com|upbit|bitfinex|moonpay|revolut|coinspot|relay|wormhole|debridge|mayan|allbridge|bridge|solver|depository|jupiter|raydium|meteora|orca|market ?maker|wintermute|gsr|jump|exchange|hot wallet|deposit|withdraw|rewards?|fee|axiom|padre|photon|bullx|trojan|gmgn|maestro|bonkbot|banana/i.test(name);

export async function closeSolscan() {
  await browser?.close().catch(() => {});
  browser = null;
  page = null;
}
