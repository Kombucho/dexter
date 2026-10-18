import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * One heavy run at a time (17 Oct: a Solana and a Robinhood thesis run side by side doubled GeckoTerminal's load and
 * half the chart reads came back empty; Karma's pacer is per process, so two processes means twice the rate).
 * sweep, rank, thesis take data/quant/.heavy.lock; a second one waits for it, and a lock whose process is gone is stale.
 */
const LOCK = () => path.join(process.cwd(), "data", "quant", ".heavy.lock");
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

export async function heavyLock(what: string) {
  let told = false;
  for (;;) {
    const cur = existsSync(LOCK()) ? (() => { try { return JSON.parse(readFileSync(LOCK(), "utf8")) as { pid: number; what: string; at: number }; } catch { return null; } })() : null;
    if (!cur || !alive(cur.pid) || cur.pid === process.pid) break;
    if (!told) { console.log(`waiting: "${cur.what}" (pid ${cur.pid}) holds the heavy-run lock since ${new Date(cur.at).toISOString().slice(11, 16)}Z`); told = true; }
    await new Promise((r) => setTimeout(r, 15_000));
  }
  writeFileSync(LOCK(), JSON.stringify({ pid: process.pid, what, at: Date.now() }));
  const free = () => { try { const c = JSON.parse(readFileSync(LOCK(), "utf8")); if (c.pid === process.pid) unlinkSync(LOCK()); } catch {} };
  process.on("exit", free);
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { free(); process.exit(143); });
}
