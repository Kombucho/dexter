import { getBase58Decoder } from "@solana/kit";
import { pumpFunCurveAddress } from "../../karma/sources/pumpfun";

/**
 * pump.fun bonding curves read straight off the chain. pump.fun's own API geo-blocks this machine, and
 * the chain is the better source anyway: one getMultipleAccounts prices 100 coins, keyless.
 *
 * Layout (verified 27 Sep 2026 against a live curve and PumpPortal's create event):
 *   8 disc | u64 virtual_token @8 | u64 virtual_sol @16 | u64 real_token @24 | u64 real_sol @32
 *   | u64 total_supply @40 | bool complete @48 | pubkey creator @49
 * Price in SOL per token = (vSol/1e9) / (vTok/1e6); market cap = price × supply/1e6.
 */
export interface CurveState {
  mcap_sol: number;
  real_sol: number;
  complete: boolean;
  creator: string;
}

const STATE_RPC = process.env.STATE_RPC_URL ?? "https://solana-rpc.publicnode.com";
const b58 = getBase58Decoder();

export { pumpFunCurveAddress as curveAddress };

export function decodeCurve(data: Buffer): CurveState | null {
  if (data.length < 81) return null;
  const vTok = Number(data.readBigUInt64LE(8));
  const vSol = Number(data.readBigUInt64LE(16));
  const realSol = Number(data.readBigUInt64LE(32));
  const supply = Number(data.readBigUInt64LE(40));
  const complete = data[48] === 1;
  const creator = b58.decode(data.subarray(49, 81));
  // A graduated curve is emptied: no reserves, no price. The DEX pool prices it from then on.
  const mcap = vTok > 0 ? ((vSol / 1e9) / (vTok / 1e6)) * (supply / 1e6) : 0;
  return { mcap_sol: mcap, real_sol: realSol / 1e9, complete, creator };
}

/** Curve states for up to any number of curve addresses, 100 per call, on the keyless state node. */
export async function readCurves(curves: string[]): Promise<Map<string, CurveState>> {
  const out = new Map<string, CurveState>();
  for (let i = 0; i < curves.length; i += 100) {
    const keys = curves.slice(i, i + 100);
    const res = await fetch(STATE_RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [keys, { encoding: "base64" }] }),
    });
    if (!res.ok) throw new Error(`state rpc ${res.status}`);
    const j = (await res.json()) as { result?: { value: ({ data: [string, string] } | null)[] }; error?: { message: string } };
    if (!j.result) throw new Error(`state rpc: ${j.error?.message}`);
    j.result.value.forEach((acc, k) => {
      if (!acc) return;
      const s = decodeCurve(Buffer.from(acc.data[0], "base64"));
      if (s) out.set(keys[k], s);
    });
  }
  return out;
}
