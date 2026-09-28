import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

/**
 * KEEPALIVE for the Fly sprite. A sprite sleeps when nothing is active, and a sleeping bot can't exit a rugging
 * position. Sprites count open TCP connections as activity, so this holds one long-lived websocket to Helius
 * (slot subscription, a few bytes a second) and writes a heartbeat line every minute to data/lp/heartbeat.log,
 * which is how we check from outside that the sprite never slept (gaps > 90s = it slept).
 */
const KEY = process.env.HELIUS_API_KEY;
const HB = path.join(process.cwd(), "data", "lp", "heartbeat.log");
mkdirSync(path.dirname(HB), { recursive: true });

let lastSlot = 0;
function connect() {
  const ws = new WebSocket(`wss://mainnet.helius-rpc.com/?api-key=${KEY}`);
  ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "slotSubscribe" }));
  ws.onmessage = (m) => {
    try {
      const j = JSON.parse(String(m.data));
      if (j.params?.result?.slot) lastSlot = j.params.result.slot;
    } catch {}
  };
  ws.onclose = () => setTimeout(connect, 5_000);
  ws.onerror = () => ws.close();
}
connect();
setInterval(() => appendFileSync(HB, `${Math.floor(Date.now() / 1000)} ${lastSlot}\n`), 60_000);
