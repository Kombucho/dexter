import { getBase58Decoder } from "@solana/kit";
import { pumpFunCurveAddress } from "../../karma/sources/pumpfun";
import { rpc } from "../rpc";

/**
 * pump.fun bonding curves read straight off the chain. pump.fun's own API geo-blocks this machine, and
 * the chain is the better source anyway: one getMultipleAccounts prices 100 coins, keyless.
 *
 * Layout (verified 27 Sep 2026 against a live curve and PumpPortal's create event):
 *   8 disc | u64 virtual_token @8 | u64 virtual_sol @16 | u64 real_token @24 | u64 real_sol @32
 *   | u64 total_supply @40 | bool complete @48 | pubkey creator @49
 * Price in SOL per token = (vSol/1e9) / (vTok/1e6); market cap = price × supply/1e6.
 *
 * Custom-start curves (seen 27 Sep 2026: NPC launched with 1,748 virtual SOL and 0.16 real SOL, so its
 * reserves said "$200k" with nobody in) make reserve-priced mcap meaningless across coins. mcap_sol is
 * therefore the standard curve's cap at the same real SOL: k = 30 SOL × 1.073B tokens, mcap = vSol²/32.19
 * with vSol = 30 + real. Checks: real 0 → 28 SOL (launch), real 85 → 411 SOL (graduation).
 */
export interface CurveState {
  /** Standard-curve equivalent market cap for the real SOL deposited: (30 + real)² / 32.19. See decodeCurve. */
  mcap_sol: number;
  /** What the curve's own reserves say. Differs from mcap_sol on custom-start curves. */
  mcap_sol_raw: number;
  /** Launched with a non-standard virtual SOL reserve (a configured starting cap, not money in). */
  custom: boolean;
  real_sol: number;
  complete: boolean;
  creator: string;
  /** Virtual reserves, in SOL and token ui units. The buy-side depth at this instant. */
  virtual_sol: number;
  virtual_tokens: number;
}

const STATE_RPC = process.env.STATE_RPC_URL ?? "https://solana-rpc.publicnode.com";
/** Keyless PublicNode starts refusing bulk getMultipleAccounts (403) after a few minutes of polling, measured
 *  27 Sep 2026. Helius takes over through the shared rate-limited client (a raw fetch collided with reads
 *  and drew 429s): 1 credit per 100 curves, so a minute of polling ~2,400 curves is ~24 credits. */
let stateDownUntil = 0;

async function multipleAccounts(keys: string[]): Promise<({ data: [string, string] } | null)[]> {
  if (Date.now() >= stateDownUntil) {
    const res = await fetch(STATE_RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [keys, { encoding: "base64" }] }),
    }).catch(() => null);
    const j = res?.ok ? ((await res.json()) as { result?: { value: ({ data: [string, string] } | null)[] } }) : null;
    if (j?.result) return j.result.value;
    stateDownUntil = Date.now() + 10 * 60_000; // back off the state node for 10 min
  }
  const r = await rpc.call<{ value: ({ data: [string, string] } | null)[] }>("getMultipleAccounts", [keys, { encoding: "base64" }]);
  return r.value;
}
const b58 = getBase58Decoder();

export { pumpFunCurveAddress as curveAddress };

/** Standard pump.fun curve market cap (SOL) at a given real SOL deposit. */
export const standardMcapSol = (realSol: number) => (30 + realSol) ** 2 / 32.19;

export function decodeCurve(data: Buffer): CurveState | null {
  if (data.length < 81) return null;
  const vTok = Number(data.readBigUInt64LE(8));
  const vSol = Number(data.readBigUInt64LE(16));
  const realSol = Number(data.readBigUInt64LE(32));
  const supply = Number(data.readBigUInt64LE(40));
  const complete = data[48] === 1;
  const creator = b58.decode(data.subarray(49, 81));
  // A graduated curve is emptied: no reserves, no price. The DEX pool prices it from then on.
  const raw = vTok > 0 ? ((vSol / 1e9) / (vTok / 1e6)) * (supply / 1e6) : 0;
  const real = realSol / 1e9;
  const custom = Math.abs(vSol / 1e9 - real - 30) > 0.5;
  const mcap = vTok > 0 ? standardMcapSol(real) : 0;
  return { mcap_sol: mcap, mcap_sol_raw: raw, custom, real_sol: real, complete, creator, virtual_sol: vSol / 1e9, virtual_tokens: vTok / 1e6 };
}

/** Curve states for up to any number of curve addresses, 100 per call, on the keyless state node. */
export async function readCurves(curves: string[]): Promise<Map<string, CurveState>> {
  const out = new Map<string, CurveState>();
  for (let i = 0; i < curves.length; i += 100) {
    const keys = curves.slice(i, i + 100);
    (await multipleAccounts(keys)).forEach((acc, k) => {
      if (!acc) return;
      const s = decodeCurve(Buffer.from(acc.data[0], "base64"));
      if (s) out.set(keys[k], s);
    });
  }
  return out;
}
