# Queued tests

No default changes. A pass would be a proposal only.

## 1. Consistent LP wallets in the pool

Harvest's last close is 2026-09-28 15:13 UTC. The first LP read is 2026-10-02 12:12 UTC. Positions opened before that read: 383435. Still open at that read: 0. no harvested position was still open at the first LP read, so presence is zero on every read.
The open-portfolio endpoint reports who is in a pool now. It was not used to explain a past read.

## 2. Fee burst

Reads with both inputs and a finished 1h path: 228.
- fee burst → 1h hold: mean/day +0.00% (90% +0.00% to +0.00%), positive days 0% of 5, max DD +0.00%, worst decile +0.00%, cost 0.0000 vs sitting 0.0000. deployed on 0 days.
On the later days (77 reads), correlation of prior-10-minute volume with next-hour active-bin fees is +0.01. Correlation of 24h fee/TVL with those fees is +0.47.

## 3. Spot versus Bid-Ask, 1h hold

Reads: 228. Out of sample is the later days.

### Later days

- no LP: mean/day +0.00% (90% +0.00% to +0.00%), positive days 0% of 3, max DD +0.00%, worst decile +0.00%, cost 0.0000 vs sitting 0.0000. sitting out is the default.
- Bid-Ask 1h: mean/day -0.03% (90% -0.06% to -0.00%), positive days 33% of 3, max DD -0.10%, worst decile -0.09%, cost 0.0010 vs sitting 0.0000. mean or compounded is not positive.
- Spot 1h: mean/day -0.16% (90% -0.27% to -0.05%), positive days 0% of 3, max DD -0.47%, worst decile -0.35%, cost 0.0050 vs sitting 0.0001. mean or compounded is not positive.

### Earlier days

- Bid-Ask 1h: mean/day -0.12% (90% -0.17% to -0.06%), positive days 0% of 4, max DD -0.48%, worst decile -0.20%, cost 0.0037 vs sitting 0.0000. mean or compounded is not positive.
- Spot 1h: mean/day -0.58% (90% -0.75% to -0.39%), positive days 0% of 4, max DD -2.30%, worst decile -0.88%, cost 0.0176 vs sitting 0.0000. mean or compounded is not positive.

## 4. Shared-funder supply, the part of MELT this snapshot has

Earliest spot read per coin that already has holder groups: 106 coins. Jito bundle ids are not on those reads, so that half was not fit.
- h6 age only, coins with a funder cluster field: mean/day -7.32% (90% -10.52% to -4.13%), positive days 0% of 5, max DD -14.22%, worst decile -10.52%, cost 0.2123 vs sitting 0.1231. deployed on 2 days.
- h6 age + shared-funder supply: mean/day -4.13% (90% -4.13% to -4.13%), positive days 0% of 5, max DD -4.13%, worst decile -4.13%, cost 0.1492 vs sitting 0.1231. deployed on 1 days.
- h24 age only, coins with a funder cluster field: mean/day -0.20% (90% -0.20% to -0.20%), positive days 0% of 5, max DD -0.20%, worst decile -0.20%, cost 0.2716 vs sitting 0.2704. deployed on 1 days.
- h24 age + shared-funder supply: mean/day -12.94% (90% -12.94% to -12.94%), positive days 0% of 5, max DD -12.94%, worst decile -12.94%, cost 0.3480 vs sitting 0.2704. deployed on 1 days.

## 5. Meta-label

Primary is age at least 72h. The secondary is top-10 share and 1h net flow, fit only on earlier coins the primary would have taken.
- h6 meta-label age>=72 then top10+flow: mean/day -0.22% (90% -0.74% to +0.29%), positive days 40% of 5, max DD -1.22%, worst decile -1.23%, cost 0.1363 vs sitting 0.1292. mean or compounded is not positive.
- h24 meta-label age>=72 then top10+flow: mean/day -1.57% (90% -4.01% to +0.86%), positive days 20% of 5, max DD -4.01%, worst decile -4.01%, cost 0.2897 vs sitting 0.2665. deployed on 2 days.

Proposed: none.

