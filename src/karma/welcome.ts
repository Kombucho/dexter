import { db } from "./db";

/**
 * A one-time note for a wallet, shown in a pop-up the first time it signs in (scripts/grant-credits.ts --welcome).
 * Row `welcome:<wallet>` in wallet_facts: { text, shown_at }. Taking it marks it shown, so it appears once.
 */
export async function takeWelcome(wallet: string): Promise<string | null> {
  const c = db();
  if (!c) return null;
  const key = `welcome:${wallet}`;
  const { data } = await c.from("wallet_facts").select("v").eq("key", key).maybeSingle().then((r) => r, () => ({ data: null }));
  const v = data?.v as { text?: string; shown_at?: string | null } | undefined;
  if (!v?.text || v.shown_at) return null;
  await c.from("wallet_facts").upsert({ key, v: { ...v, shown_at: new Date().toISOString() }, exp: null, updated_at: new Date().toISOString() }, { onConflict: "key" }).then(
    () => undefined,
    () => undefined,
  );
  return v.text;
}
