import { cookies } from "next/headers";
import { SESSION_COOKIE, canRead, chargeRead, clientIp, resolveAccess } from "./access";
import { CREDIT_USD, HOLDER_USD, botSubject, keyFrom, walletForKey } from "./credits";

/**
 * The coin read gate for the coin page's side data (/now, /holders, /flow): the same rule as the scan itself. Null when
 * the read is allowed (and charged, once per coin per day); otherwise the 402 to return. Answers `available: false`
 * so the page's panels simply hide.
 */
export async function gateCoinRead(req: Request, mint: string): Promise<Response | null> {
  const apiKey = keyFrom(req.headers);
  const keyWallet = await walletForKey(apiKey);
  if (apiKey && !keyWallet) return Response.json({ available: false, error: "unknown API key" }, { status: 401 });
  const ip = clientIp(req.headers);
  const access = await resolveAccess((await cookies()).get(SESSION_COOKIE)?.value, ip, keyWallet, keyWallet ? null : botSubject(req.headers.get("user-agent") ?? "", ip));
  if (!(await canRead(access, mint, false)))
    return Response.json(
      {
        available: false,
        error: `out of free coin reads today (${access.daily} a day)`,
        api: { message: `Karma runs on $KARMA: hold $${HOLDER_USD}+ to read stored scans free, or $${CREDIT_USD} a read in credits.`, credits: "https://karmawtf.app/credits" },
      },
      { status: 402 },
    );
  await chargeRead(access, mint, false);
  return null;
}
