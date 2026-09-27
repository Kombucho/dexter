/**
 * PumpPortal's free stream: every pump.fun launch and every graduation, the moment they land.
 * (Per-coin trade streams need a funded key, PUMPPORTAL_API_KEY; the free tier refuses them.)
 *
 * The create event is already a read: the dev's own first buy (size in SOL and share of supply) is in
 * it, and so is the curve. A dev taking 10%+ in the create tx is the KNOTS shape (3.16% there, plus
 * three wallets within 104 s), so we keep it on the coin for triage.
 */
export interface CreateEvent {
  mint: string;
  creator: string;
  symbol: string;
  name: string;
  curve: string;
  dev_buy_tokens: number;
  dev_buy_sol: number;
  mcap_sol: number;
  pool: string;
}
export interface MigrationEvent {
  mint: string;
  pool?: string;
}

const URL = "wss://pumpportal.fun/api/data";
const TOTAL_SUPPLY = 1_000_000_000;

export function pumpPortal(handlers: { onCreate: (e: CreateEvent) => void; onMigration: (e: MigrationEvent) => void; log?: (m: string) => void }) {
  let ws: WebSocket | null = null;
  let backoff = 1000;
  let closed = false;
  const log = handlers.log ?? (() => {});

  const open = () => {
    const key = process.env.PUMPPORTAL_API_KEY;
    ws = new WebSocket(key ? `${URL}?api-key=${key}` : URL);
    ws.onopen = () => {
      backoff = 1000;
      ws!.send(JSON.stringify({ method: "subscribeNewToken" }));
      ws!.send(JSON.stringify({ method: "subscribeMigration" }));
      log("pumpportal: connected");
    };
    ws.onmessage = (ev) => {
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (m.txType === "create" && typeof m.mint === "string") {
        handlers.onCreate({
          mint: m.mint,
          creator: String(m.traderPublicKey ?? ""),
          symbol: String(m.symbol ?? ""),
          name: String(m.name ?? ""),
          curve: String(m.bondingCurveKey ?? ""),
          dev_buy_tokens: Number(m.initialBuy ?? 0),
          dev_buy_sol: Number(m.solAmount ?? 0),
          mcap_sol: Number(m.marketCapSol ?? 0),
          pool: String(m.pool ?? "pump"),
        });
      } else if (m.txType === "migrate" || m.txType === "migration" || (typeof m.mint === "string" && "pool" in m && !("txType" in m))) {
        handlers.onMigration({ mint: String(m.mint), pool: typeof m.pool === "string" ? m.pool : undefined });
      } else if (typeof m.message === "string" && !/subscribed/i.test(m.message)) log(`pumpportal: ${m.message}`);
    };
    ws.onclose = () => {
      if (closed) return;
      log(`pumpportal: closed, retry in ${backoff / 1000}s`);
      setTimeout(open, backoff);
      backoff = Math.min(backoff * 2, 60_000);
    };
    ws.onerror = () => ws?.close();
  };
  open();
  return {
    close() {
      closed = true;
      ws?.close();
    },
  };
}

export const devBuyPct = (tokens: number) => (tokens / TOTAL_SUPPLY) * 100;
