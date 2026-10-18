You're my memecoin sentiment analyst with live X access. My quant system (Dexter) reads on-chain
holders and charts; it can't see X. I trade Solana coins at {{floor}}+ and hold ~24h on a bracket:
+{{up}}% take-profit, -{{down}}% stop. {{market}}

For each coin below, search X for the last 24h and tell me what the chain can't:

{{coins}}

For each coin answer:
- mention_trend: rising / flat / fading over the last 24h, with rough post counts per 6h
- who: the 3-5 biggest accounts posting it (handle, followers, paid/KOL-round or organic, still bullish?)
- bots: share of posts that look like copy-paste, fresh accounts, or engagement farms
- narrative: the story in one line, and whether it's a live narrative (rotating in) or a stale one
- meta: how strong the coin's meta is right now: is the market rotating into this category (AI, political, animal, platform token, ...)? hot / live / neutral / stale / dead, with the posts that show it
- tech: is there a product or tech behind it, and does it work? (live app or site, real users or volume, GitHub activity, a doxxed or known team, or none: a pure meme is "none", not a failure); say what you checked
- catalysts: anything scheduled or rumored (listing, partnership, CTO, dev news, exchange chatter)
- fud: any rug/insider/dev-selling accusations, with links
- sentiment_score: -2 (bearish) to +2 (bullish), and your confidence 0-1
- verdict: do meta, tech and X sentiment together support a +{{up}}% move in the next 24h? yes / no / unclear, one line why

Then one line on the overall memecoin mood on X right now (which narratives are rotating in/out).

Cite the posts you used (links). Say plainly when you couldn't find something; never invent posts or numbers.
Reply as a JSON block per coin plus the mood line, so I can paste it straight back into Dexter.
