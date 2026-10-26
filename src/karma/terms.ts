/**
 * Short definitions for every judgement word Karma puts on a page, shown when you hover or tap the word (<Term>).
 * One or two plain sentences each; the long version is the glossary entry `anchor` points to.
 */
export const TERMS: Record<string, { says: string; anchor?: string }> = {
  // The coin page's top verdict.
  DANGER: { says: "Real risk on record: a dev with a bad record, insiders grabbing the launch, a known crew, or callers who sell on their followers. Read the reasons before you buy.", anchor: "verdict" },
  CAREFUL: { says: "One thing on record is worth watching. Not a deal-breaker on its own; read the reason.", anchor: "verdict" },
  "NO RED FLAGS": { says: "Nothing on record against it in what Karma can see on the chain. No coin is 100% safe: scam tools evolve faster than anything, and no tool keeps up with all of them. We do our best to keep your bags safe.", anchor: "verdict" },
  READING: { says: "Karma is still reading the dev, the launch and the callers. Give it a few seconds.", anchor: "verdict" },
  "NO RECORD": { says: "Karma has nothing on this coin's dev, launch or callers yet. No record isn't a clean record.", anchor: "verdict" },
  "PARTLY READ": { says: "Clean on what Karma could read, but part of the coin (usually its launch) couldn't be read on this chain yet.", anchor: "verdict" },
  // The holder scan's verdict.
  COORDINATED: { says: "A big share of the coin sits with wallets acting together (one funder behind many wallets, launch insiders, a wallet farm) instead of independent buyers. They can sell together, onto you.", anchor: "connected-wallets" },
  CAUTION: { says: "Some warning signs in who holds it or how it trades, none decisive on its own.", anchor: "verdict" },
  CLEAN: { says: "The holders look like independent people; Karma found no coordination among them. No coin is 100% safe: scam tools evolve faster than anything, and no tool keeps up with all of them. We do our best to keep your bags safe.", anchor: "verdict" },
  "RISK · DANGER": { says: "The coin itself can trap you: liquidity one wallet can pull, or a token that can block or tax selling.", anchor: "liquidity" },
  // Where the coin is in its life.
  DEAD: { says: "Down to about 5% of its high or less, with almost nobody trading it." },
  QUIET: { says: "Under $10k traded in the last day." },
  RUNNING: { says: "Up 30% or more in the last 24 hours." },
  "AT HIGHS": { says: "Within 20% of its all-time high." },
  BLEEDING: { says: "Down 30% or more in the last 24 hours." },
  COOLING: { says: "Down 10 to 30% in the last 24 hours." },
  STEADY: { says: "Not moving much either way." },
  // The coin, now.
  "TWIN WALLETS": { says: "Two wallets that, on many coins and for many different callers, buy in the same second in matching sizes and sell in the same second. Karma counts them as one buyer. It doesn't say anything about the coin itself.", anchor: "twin-wallets" },
  "PAID BY": { says: "Another wallet signed this holder's trades and paid the SOL. Either a trading app paying on its user's behalf, or one wallet buying a coin into another. Open the payer to see which: an app pays for thousands of strangers, a person pays for a few wallets." },
  // The dev card.
  "LAUNCH FACTORY": { says: "This dev has launched 50 or more coins. That's a bot or a shop shipping coins in bulk, not someone building one project: a few of them graduating doesn't change that. Expect this coin to be dropped like the others." },
  // The corner profile (My Karma).
  "IF YOU APED": { says: "A pretend $100 buy of each coin you checked, at its price when Karma checked it, traded by simple rules: sell half at 2× (your $100 back), sell the rest when it falls 40% from its high, sell everything if it halves first, 2% fees a trade. Peaked: the highest it went after your check. Now: where it is today. Not your real trades." },
  // Caller grades.
  S: { says: "Chad: rarely sells into followers, and followers did clearly better than usual. Needs 15+ settled calls.", anchor: "grade-math" },
  A: { says: "Solid: followers did better than with a typical caller. Needs 10+ settled calls.", anchor: "grade-math" },
  B: { says: "Fair: about as good as a typical caller for the people who follow.", anchor: "grade-math" },
  C: { says: "Coinflip: worse than typical for followers.", anchor: "grade-math" },
  D: { says: "Exit liquidity: sells into followers more than most callers.", anchor: "grade-math" },
  F: { says: "Larper: sells into followers about twice as often as most callers, or worse.", anchor: "grade-math" },
};
