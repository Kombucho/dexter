import Anthropic from "@anthropic-ai/sdk";

/**
 * The young hunter's last word before an order (Pedro, 29 Oct: "give dexter a brain (sonnet extra?)" and "It's really
 * important that you listen to Karma, spot any fake pumps and accumulation and talk to Karma itself or karma data").
 * Sonnet 5.5 with extended thinking reads the whole read (every lens, Jev's odds) plus Karma's stored scan in the raw
 * (market structure: wash share, fresh flow, depth; holder entry caps, Sybil / manufactured holders, clusters, bundles,
 * crews, insiders) and the Ichimoku plan, and answers yes / no with the reason. Fake-pump and accumulation shapes are
 * vetoes, never buy reasons. Its key: ~/.config/dexter/anthropic.env (outside the repo). No key or no answer = no trade.
 */
const MODEL = process.env.YOUNG_BRAIN_MODEL ?? "claude-sonnet-5-5";
const CAP = 120_000; // characters of evidence (~30k tokens)

export type BrainCall = { trade: boolean; confidence: number; reason: string; vetoes: string[]; cost_usd: number };

const clip = (x: unknown, n: number) => { const s = JSON.stringify(x ?? null); return s.length > n ? s.slice(0, n) + "…(cut)" : s; };

export async function brain(input: { symbol: string; mint: string; age_h: number; mcap: number; plan: Record<string, unknown>; ichi: Record<string, unknown>; karmaScan: unknown; dossier: unknown; jev: unknown; gmgn?: unknown; note?: string }): Promise<BrainCall> {
  if (!process.env.ANTHROPIC_API_KEY) return { trade: false, confidence: 0, reason: "no brain key", vetoes: ["no_key"], cost_usd: 0 };
  const client = new Anthropic();
  const prompt = `You are the final judge for Dexter, an autonomous Solana memecoin trader spending real money ($20 apes with one $20 add, $300 bankroll). One coin passed the cheap gates: GMGN safety fields, a 5m Ichimoku setup (20/60/120/30) and Karma's verdict "clean". Decide whether to place the plan's order.

Rules:
- Karma first. Read karma_scan (raw) and dossier.karma_now. Any shape of a FAKE PUMP or ENGINEERED ACCUMULATION is a veto, never a buy reason: wash / self-traded volume, volume far above liquidity, fresh-wallet flow driving the move, identical-amount buys from many wallets (one hand) still holding, an insider-shaped cohort or connected wallets funded by one purse holding meaningful supply, top-20 holders who entered at caps far below now, Sybil / manufactured holder books, crews that travel together, linked sellers, sibling-coin overlap, thin or fake depth in market_structure.
- Exception, Pedro's rule: a "coordinated" verdict may still trade when the coordinated wallets are Karma S/A callers or traders (dossier.karma_now.holders_vs_memory.sa_holders) and no top holder is graded bad. Judge whether the S/A wallets ARE the coordination (bought together early, still holding) rather than bystanders next to a different cluster; if the purse-funded cluster is someone else, veto.
- A staircase chart (straight climb, almost no red, low volume vs mcap) is manufactured: veto.
- The historical base rate is poor: in backtests the Ichimoku plan alone hit TP1 before the stop only ~35% of the time (break-even ~50%). Say yes only if the evidence is genuinely better than that base rate. When unsure, no.
- Jev's drop/rug odds are inputs, not orders.

Answer with your reasoning hidden in thinking, then ONLY a JSON object: {"trade": true|false, "confidence": 0..1 (your probability TP1 comes before the stop), "reason": "two sentences max", "vetoes": ["short tags of every red flag you saw"]}

coin: ${input.symbol} ${input.mint} · age ${input.age_h}h · mcap $${Math.round(input.mcap).toLocaleString("en-US")}
${input.note ? `THIS CALL: ${input.note}\n` : ""}ichimoku_5m: ${clip(input.ichi, 2000)}
plan (price units, entry/sl/tp1/tp2): ${clip(input.plan, 2000)}
jev: ${clip(input.jev, 2000)}
gmgn_flags (GMGN's own read, a cross-check: where it disagrees with Karma, say which you believe and why): ${clip(input.gmgn, 1500)}
karma_scan: ${clip(input.karmaScan, CAP * 0.45)}
dossier: ${clip(input.dossier, CAP * 0.5)}`;
  try {
    const r = await client.messages.create({ model: MODEL, max_tokens: 12_000, thinking: { type: "adaptive" } as never, messages: [{ role: "user", content: prompt }] });
    const text = r.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("");
    const j = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as Partial<BrainCall>;
    // Sonnet-class pricing ($3 / $15 per million in / out tokens) for the log; the bill is the source of truth
    const cost = (r.usage.input_tokens * 3 + r.usage.output_tokens * 15) / 1e6;
    return { trade: j.trade === true, confidence: Number(j.confidence ?? 0), reason: String(j.reason ?? ""), vetoes: Array.isArray(j.vetoes) ? j.vetoes.map(String) : [], cost_usd: +cost.toFixed(4) };
  } catch (e) {
    return { trade: false, confidence: 0, reason: `brain error: ${(e as Error).message.slice(0, 160)}`, vetoes: ["brain_error"], cost_usd: 0 };
  }
}
