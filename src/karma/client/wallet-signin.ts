"use client";

/**
 * Wallet sign-in from the browser: the injected wallet (Phantom, Backpack, Solflare) signs a plain-text line, the
 * server checks it and sets a session cookie naming the wallet. No transaction, no fees, no wallet-adapter dependency:
 * every major Solana wallet injects connect() + signMessage().
 */

interface InjectedWallet {
  connect: () => Promise<{ publicKey: { toString(): string } } | void>;
  publicKey?: { toString(): string } | null;
  signMessage: (msg: Uint8Array, display?: string) => Promise<{ signature: Uint8Array } | Uint8Array>;
}

declare global {
  interface Window {
    phantom?: { solana?: InjectedWallet };
    solana?: InjectedWallet;
    backpack?: InjectedWallet;
    solflare?: InjectedWallet;
  }
}

const injected = () => window.phantom?.solana ?? window.backpack ?? window.solflare ?? window.solana ?? null;

// Must match signInMessage() in lib/karma/access.ts byte for byte.
const message = (wallet: string, host: string, issuedAt: string) =>
  `Karma: sign in to unlock coin scans.\nNo transaction, no fees.\n\nWallet: ${wallet}\nDomain: ${host}\nIssued: ${issuedAt}`;

/** Signs in with the browser's wallet. Throws a readable error when there is none or the user cancels. */
export async function signInWithWallet(): Promise<string> {
  const w = injected();
  if (!w && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)) {
    // A phone's normal browser has no wallet in it: reopen this page inside Phantom's own browser, where it does.
    const here = encodeURIComponent(window.location.href);
    window.location.href = `https://phantom.app/ul/browse/${here}?ref=${encodeURIComponent(window.location.origin)}`;
    throw new Error("opening this page in Phantom… sign in from there.");
  }
  if (!w) throw new Error("no Solana wallet found in this browser. install Phantom, Backpack or Solflare.");
  const res = await w.connect();
  const pk = (res && "publicKey" in res ? res.publicKey : w.publicKey)?.toString();
  if (!pk) throw new Error("wallet didn't share an address");
  const issuedAt = new Date().toISOString();
  const signed = await w.signMessage(new TextEncoder().encode(message(pk, window.location.host, issuedAt)), "utf8");
  const sig = signed instanceof Uint8Array ? signed : signed.signature;
  const r = await fetch("/api/auth", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: pk, issuedAt, signature: btoa(String.fromCharCode(...sig)) }),
  });
  const j = (await r.json().catch(() => ({}))) as { error?: string; welcome?: string | null };
  if (!r.ok) throw new Error(j.error ?? "sign-in failed");
  if (j.welcome) showWelcome(j.welcome);
  return pk;
}

/** The one-time note a wallet gets on its first sign-in (lib/karma/welcome.ts), over whatever page signed in. */
function showWelcome(text: string): void {
  const back = document.createElement("div");
  back.setAttribute("role", "dialog");
  back.setAttribute("aria-modal", "true");
  back.style.cssText = "position:fixed;inset:0;z-index:1000;display:grid;place-items:center;padding:16px;background:rgba(20,18,15,.55)";
  const box = document.createElement("div");
  box.style.cssText =
    "max-width:420px;width:100%;background:var(--background,#efece2);color:var(--foreground,#14120f);border:2px solid currentColor;box-shadow:6px 6px 0 currentColor;padding:22px 22px 18px;font-family:inherit;text-align:center";
  const p = document.createElement("p");
  p.textContent = text;
  p.style.cssText = "margin:0 0 18px;font-size:18px;line-height:1.45";
  const ok = document.createElement("button");
  ok.textContent = "OK";
  ok.style.cssText = "border:2px solid currentColor;background:var(--foreground,#14120f);color:var(--background,#efece2);padding:8px 28px;font:inherit;letter-spacing:.1em;cursor:pointer";
  const close = () => back.remove();
  ok.onclick = close;
  back.onclick = (e) => { if (e.target === back) close(); };
  box.append(p, ok);
  back.append(box);
  document.body.append(back);
  ok.focus();
}

export async function signOut(): Promise<void> {
  await fetch("/api/auth", { method: "DELETE" });
}
