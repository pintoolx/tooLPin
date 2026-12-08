# tooLPin

tooLPin helps liquidity providers on Solana choose pools and check the positions they hold. It
covers every Solana DEX that CoinGecko tracks: it screens and rates pools, backtests a range position
over real candles, forecasts the next days, and reads a wallet's positions. Tokenized stock pools
have their own page.

It can also prepare two kinds of transaction: opening a position on ten venues, and moving an Orca
position. The visitor signs each one in their own wallet; tooLPin never holds an LP's keys or funds.
The only thing it runs by itself is LP incentives, where its key sets each LP's stake on a sponsor's
Kamino farm (see Incentives below).

- Live app: https://toolpin-production-a5b4ae2f.up.railway.app
- Demo video: _to be added before submission_

Built for the Superteam Earn track "Long Tail: Trading & Financial Markets with CoinGecko Data".

## What it does

**Market today (the home page).** Every listed Solana pool holding at least $100K (about 700),
read for an LP. Five figures: fees paid to LPs, the venue that paid the most, the median fee yield,
how much volume sits in venues that take no public liquidity, and whether the US stock market is
open. Nine cards: most fees paid to LPs, highest fee yield, best paid for the risk, dollar pairs,
new this week, tokenized stocks furthest from their reference, LP fees by venue, rating moves and
live incentives. The fee figures and cards switch between the last hour, 6 hours and 24 hours.
"Paid for the risk" is fees earned per $1 lost to arbitrage over 90 days, worked out for every pool
on the page by a background run. Each card's title opens All pools in the same order. Each day the
server keeps a snapshot of every listed pool's grade and figures (`cache/snapshots/`, one small file
a day); the rating-moves card lists the pools whose grade changed since the last one, and the
wallet page notes a move for each position's pool. The header, with a pool search, stays at the top
of the screen on every page.

**How the numbers are checked.** The site's method page opens with a live example of the gap
between fee APR and what LPs keep: the pool paying the most fees whose fees still fell short of its
arbitrage loss. The validation results and the known limits follow.

**Talk.** A thread at the foot of every pool's page, and every pool's posts in one feed (Talk, in the
header). Posting needs a wallet that signs a short message once: no transaction, no fee. The server
checks the Ed25519 signature against the text it issued and sets a cookie. Beside each post the
server prints the author's position in that pool, read from Solana as the post is made:
- a size band (under $100, $100 to $1K, $1K to $10K, over $10K) and whether it is in range;
- or "no position in this pool";
- or "position not checked on this venue", where tooLPin does not read positions (Meteora DAMM v1 among them).

Any wallet may post, and the stamp shows readers which authors have money in the pool. A post is plain
text up to 500 characters with no links: anything shaped like `name.tld` is refused, after
look-alike and invisible characters are folded. Each wallet may post once every 30 seconds and 20
times a day. A post reported by three wallets folds. Moderators (wallets in `TALK_ADMINS`) can
hide, show and ban, and authors can delete their own posts. Everything is one append-only file of
JSON lines (`data/talk.jsonl`), which is also the moderation log. Threads opened on 7 December
2026, and no post was seeded.

**Incentives.** A sponsor, often a token's team, can put up a reward for any pool on a venue whose
positions tooLPin measures. The reward streams by the second, for as long as the sponsor sets (a
week by default), to every LP in the pool in proportion to their liquidity at the price. LPs need
not know about tooLPin: each one's share builds up in the farm, and they claim it (or anyone
presses "Claim for every LP") straight into their own wallet. The sponsor can leave addresses out,
such as its own liquidity, and can stop the stream and take back what is not yet released at any
time. The pool page shows a running campaign above "Open a position", pool lists tag the pool, and
My positions lists what each campaign has paid the wallet with a Claim button; every campaign, with
each LP's stake, every measurement round and the accounts to check on Solana, is under Incentives.

**Rating.** Every listed pool holding at least $100K and every tokenized stock pool is rated in the background
and again each day. Any other pool is rated when its page is opened, and the grade is kept. A pool
gets four grades from S (best) to F, and one overall. Each grade is worth points (S 5 down to F 0),
and the total out of 20 sets the overall grade: S from 17, A 14, B 11, C 8, D 5. The overall grade
can be at most two letters above the weakest grade, and S needs every grade at A or better, so a
high yield cannot make up for a price that keeps leaving every range.

- Profitability: fees earned per $1 lost to arbitrage, or the 30-day fee yield when that grades
  lower (pegged pairs: fee yield).
- Income stability: how much of the volume came on the busiest tenth of days.
- Price risk: 90-day volatility (pegged pairs: the furthest the price sat from its norm for three
  hours).
- Flow quality: how much of the LP fee is left once each sampled trade is marked against the price
  five minutes later.

Checks (token authorities, holders, TVL sanity, fee source, volume against the venue's own figure,
and idle pools with fees under 0.5% a year on TVL) make the grade F when one fails. Every scale is
fixed and printed under the grade with the figures behind it. Pools with under 14 days of history
are not rated.

**My positions.** Connect a Solana wallet (any Wallet Standard wallet: Phantom, Solflare,
Backpack and others) or paste any address to see its LP positions on Orca Whirlpool, Raydium CLMM,
Byreal, PancakeSwap v3, Meteora DLMM, Meteora DAMM v2, and LP tokens of Raydium CPMM, Raydium AMM v4
and PumpSwap. Each position is valued at the pool's on-chain price with CoinGecko's token prices, and
gets: whether it is in range, its share of the liquidity at the price and the fees that share earns
a day at today's volume, the expected loss to arbitrage a day at the pool's 30-day volatility
(loss-versus-rebalancing), the chance the price is inside the range in 7 days, the pool's rating,
and the best-rated listed pool for the same pair when it is rated higher. One click backtests the
position's own range over the last 30 days. Connecting only reads the address, and nothing about
the wallet is stored on the server.

**Moving a position.** For an Orca Whirlpool position the page says what a rule that re-centres
when the price leaves the range would do now, links to that rule's 30-day backtest on the pool, and
can prepare the move: one transaction that takes the liquidity out, swaps in the same pool to the
mix the new range holds, and puts it back around the price. The server builds it, has the cluster
simulate it, and shows what the simulation did before anything is signed: the new range, the swap,
what ends up in the position, what is left loose in the wallet, and the cost. A move whose
simulation fails, or loses more than 1.5% to the swap, is not handed out. The owner signs it in
their own wallet. tooLPin never holds the wallet's keys or funds, has no program of its own on
chain, and never rebalances a position automatically. The analyst can be given a wallet too: it then starts from the
positions it holds and can replay a position's own range, passive or re-centred on exit. One run
with a wallet was made on the live site on 2026-12-07 (16 tool calls, 84 seconds, nothing removed
from the brief); the replay of a position's own range was added after it and is checked by running
the tool alone against the pool page, not yet by a full run.

**Opening a position.** On a pool page, a position can be opened from one token the wallet holds
(SOL is paid as SOL). One transaction swaps part of it in the pool, opens the position and adds the
liquidity, sized by the program at the price it sees. As with a move, the server builds the
transaction, has the cluster simulate it, and shows what the simulation's own token transfers did
before anything is signed: the range, the swap, what goes into the position, what is left in the
wallet, the swap cost and the rent. An opening is not offered if its simulation fails, loses more
than 1.5% to the swap, or would leave more than a quarter of the amount outside the position.

- **Venues.** Ten venues, which hold 641 of the 674 open pools the site lists:
  - Orca Whirlpool, Raydium CLMM, Byreal CLMM and PancakeSwap v3: a range around the price.
  - Meteora DLMM: a range of at most 69 bins. On pools with narrow bins the range is narrower than
    asked, and the preview says so.
  - Meteora DAMM v2: the pool's own range.
  - Raydium CPMM, Raydium AMM v4, PumpSwap and Meteora DAMM v1: every price, for the pool's LP
    token. On DAMM v1's stable pools the swap price is measured by simulating a small swap first,
    because a stable curve's price is not the ratio of its reserves.
  - MetaDAO, Jupiter Lend, Orca's legacy pools, FluxBeam, Saros DLMM, DeFiTuna and Meteora DLMM Pro
    link to the venue instead.
- **Sizing on Raydium CLMM and PancakeSwap v3.** These programs size a position from one token, so
  tooLPin sizes it to survive the price moving against it before it lands: as far as the pool's own
  one-minute moves over the last day reach in 20 seconds (1.3 standard deviations, never under
  0.02%). The narrower the range, the more stays in the wallet. The page prepares the transaction
  again when the visitor presses sign, so the 20 seconds only need to cover the wallet's
  confirmation. Measured on 2026-12-07 on nine pools: dollar pairs (band 0.02%) left 2.1% at ±1%,
  0.5% at ±5% and 0.2% at ±20%; SOL/USDC, RAY/SOL, a tokenized stock and a small token (band 0.11% to
  0.13%) left 9% to 18% at ±1%, 2.4% to 3% at ±5% and under 1% at ±20%.
- **Signers.** An Orca, Raydium CLMM, Byreal, PancakeSwap or DAMM v2 position is made from a new
  mint, which has to sign once. That one-time key is made in the visitor's browser and signs after
  the wallet, the order wallets expect when a transaction has more than one signer. A Meteora DLMM
  position sits at an address derived from the wallet, and the LP-token venues create only a token
  account, so there the wallet is the only signer. The signed transaction goes to the cluster
  through the server, which can neither change it nor sign it.
- **Byreal.** The two Byreal pools with Byreal's dynamic fee swap through `swap_v3_dyn`, which names
  each token's Pyth price account. A wide range on Byreal can open a part of the pool's price range
  no position has used yet, at about 0.0026 SOL each, which closing does not return; the preview
  says so.
- **Checks.** Simulated on mainnet on 2026-12-07, nothing signed or sent: 100 openings on about 30
  pools, at most four per venue, of about $100, $2,000 and $20,000, ranges ±1% to ±20%, paying SOL
  or a stablecoin. Transactions were 627 to 1,206 bytes. The swap cost 0.005% to 1.3% of the
  amount, the higher end on thin, high-fee pools. What stayed in the wallet was 0.14% to 0.26% on
  Meteora and the LP-token venues, 0.5% on Orca and Byreal, and 0.9% to 12.6% on Raydium CLMM and
  PancakeSwap v3 (before the sizing band followed each pool's volatility; see above). Rent and
  network fee came to 0.001 to 0.010 SOL, and 0.042 SOL on Meteora DLMM, whose position account is
  8 KB. The other attempts in those runs were refused, mostly because the test wallet did not hold
  the token, otherwise for the reasons above. Meteora DAMM v1 was added the same day and checked on
  all 19 of its listed pools, $100 and $1,000 each, paying SOL or USDC: 38 of 38 prepared, 845 to
  943 bytes, swap cost 0.007% to 1.13%, 0.15% to 0.23% left in the wallet. The browser's part was
  tested with a stand-in wallet, on one venue signed by the wallet alone and on one with the page's
  key, and the page's signature verifies. No opening has been signed and sent by us.

**Sharing a pool.** "Copy a link to this pool" gives a link (`/p/<pool>?amount=...&pay=...&width=...`)
whose preview in a chat or a feed carries an image drawn for that pool when it is asked for (its
name, venue, LP rating, fee yield and size, kept ten minutes), and which opens
the pool page with the sharer's amount and range filled in. The same opening is served to the
[Solana Actions specification](https://solana.com/developers/docs/tools/actions), version 2.4:
`GET /api/actions/open/<pool>` describes it, `POST` with `{"account": ...}` returns the
transaction, `/actions.json` maps the share link to it, and the cross-origin headers the
specification asks for are set. The pool page itself is the client it has been checked with.
Whether a feed turns such a link into buttons is up to clients tooLPin does not control: as
observed on 2026-12-07, Phantom's documentation says it has discontinued Blinks, and the Dialect
registry that decided which links unfurl on X did not resolve. The share link is therefore built
to work as an ordinary link with a preview, and nothing here is claimed to unfurl. A client of the
Action that sends no key of its own gets the transaction with the mint's signature already on it:
the server makes that key, signs once and drops it, and the key controls nothing once the mint
exists.

**Protocols.** LP fees venue by venue, with Raydium and Meteora split into their
products: pools, TVL, volume, LP fees, the cut of the fee LPs keep as read on chain, fee yield,
fees per $1 lost and the spread of ratings. Thirty days of volume per venue from CoinGecko's
exchange data. A table of how each venue pays its LPs (share of the fee, variable fees, whether
fees compound in the pool or wait to be claimed, who earns rewards, what opening a position
costs). And the same pair side by side on every venue that lists it.

**All pools.** By default, the listed pools holding at least $100K, with rating, fee tier, TVL,
volume, LP fees, fee yield, fees per $1 lost and 24h price. Every column sorts, the window switches
between 1h, 6h and 24h, categories filter the list (SOL, BTC and ETH pairs, dollar pairs, stocks,
new this week), and a watchlist is kept in the browser. A search covers every Solana pool CoinGecko
tracks, and its results sort the same way. With unlisted tokens or a TVL floor under $100K, the list
comes from CoinGecko page by page, and CoinGecko sorts it by TVL, volume or 24h price only. Fee tier
and the share of fees that reaches LPs are read from each pool's account on Solana, because
CoinGecko does not carry them.

**Pool page.** Price and volume, buy and sell flow, how concentrated recent flow is among a few
signers, token health (holders, top-10 share, mint and freeze authority), and pool depth from
independent sources. A cross-check table puts CoinGecko's volume and our modelled LP fees next to
the venue's own figures. Two more panels show where else the same pair can be LPed (fee tier, TVL,
volume and fee APR on every venue) and which perpetuals could hedge the position, with their
funding rates. The page links to the pool on its venue (Orca, Raydium, Meteora
and PancakeSwap, each link form checked in a browser) and on Solscan, and a pool can be put on the
watchlist from here.

In the other-venues panel, "Run this position on every venue" replays the backtest form's position
on up to six of them, each with its own candles, liquidity and fee. Rewards the venue pays on top of fees are shown separately, from its own API.

**Backtest.** A range position replayed over CoinGecko candles: fees, impermanent loss, net
result against simply holding, time in range, drawdown. Every assumption is printed under the
result, with a sensitivity line for the least certain input (pool liquidity). After a run the
address bar carries the settings that differ from the page's defaults, so a run can be bookmarked or
sent to someone and reopens to the same figures.

**Strategies.** The position can be left passive or managed: rebalance when the price leaves the
range (at once or after a wait) or on a schedule, choose the asset split after each rebalance or
keep the tokens and swap nothing, and reinvest fees or hold them aside. Swap cost, price impact
and network cost are charged. "Suggest strategies" tries 70 setups, ranks them on the first two
thirds of the period, and shows what each then did on the last third, which the ranking never saw.
The range can also be set on the chart: drag either bound and the backtest reruns. On venues that
add fees to the pool's reserves (Raydium CPMM and AMM v4, PumpSwap) fees compound by default, as
they do there; an opening cost can be entered and is taken off the result.

**Forecast.** 500 simulated paths built from the pool's own last 90 days: probability of staying in
range, when the range is likely to be left, the spread of outcomes against holding, and the fee
APR needed to break even against arbitrage losses.

**Analyst (optional).** The visitor states a goal (deposit, horizon, assets, risk appetite), and an
AI analyst decides which of the tools above to run and in what order. It screens pools, reads their
data, backtests ranges and strategies, re-tests a good result on days it did not use to pick it, and
runs forecasts. Each step shows as it happens. The brief cites the results it relies on, and every
number on the page is printed from those results by tooLPin's code; the model chooses what to run
and writes the text. Any sentence with a number that no cited result contains is removed before
display. Each result links to the pool page with the same settings, and the last finished brief is
kept in the browser, so a reload does not lose a run. It needs an Anthropic API key; without one the
rest of the app works unchanged.

**Tokenized stocks.** Stocks, ETFs and commodities with LP-able Solana pools, each priced against a
perpetual's index: premium per pool, hedge funding, and how the pool behaves while the stock market
is shut (volume and volatility by session, and the size of weekend gaps).

![Overview](docs/screenshots/1-overview.png)
![Backtest with its assumptions](docs/screenshots/2-backtest.png)
![Forecast](docs/screenshots/3-forecast.png)
![Tokenized stocks](docs/screenshots/4-tokenized-stocks.png)

## Setup

Requires Node.js 22.9 or later. The code is TypeScript. The one runtime package is Anthropic's SDK,
used only by the optional Analyst page; nothing is bundled or shipped to the browser beyond the
compiled modules.

```sh
npm install               # TypeScript compiler, Node types and the Anthropic SDK
cp .env.example .env      # then put your CoinGecko Pro API key in .env (ANTHROPIC_API_KEY is optional)
npm start                 # compiles to dist/, then serves http://localhost:8787
npm test                  # unit tests for the LP maths
npm run validate          # checks the fee model against the chain, takes about 8 minutes
npm run check:incentives  # runs a whole incentive campaign on Kamino's deployed program, locally, about 2 minutes
```

Keys stay on the server. The browser only ever talks to this server's `/api/*` routes.
The first visit to Market today starts the background run behind the ratings: up to about 100
pages per pool the first time (some 60,000 calls for about 800 pools, three pools at a time, paced
at roughly 400 calls a minute, so a few hours), then a few calls per pool each day because past
windows are cached. Ratings are saved in `cache/ratings.json`, so a restart shows the last ones
straight away. `CG_DAILY_CALLS` caps what the server spends in a day (default 40,000; the run
picks up where it stopped). `RATINGS=off` skips the background run: pools are then rated only
when their page is opened. On a host, keep `cache/` on a persistent volume so a redeploy does not pay for
the first run again.
Responses are cached on disk in `cache/`; closed candle and trade windows are cached for good, so a
second backtest of the same pool costs no API calls.

Threads keep their posts and the key that signs sign-in cookies in `DATA_DIR` (default `data/`; on a
host, a persistent volume). `TALK_ADMINS` lists moderator wallets, comma-separated. `TALK=readonly`
stops new posts and leaves reading on.

Incentives need `INCENTIVE_KEY`, the base58 secret key tooLPin sets stakes with. It holds no
reward, only each sponsor's SOL for entry rent and fees, counted per campaign. Campaigns are kept in
`DATA_DIR/incentives.json` and every round in `DATA_DIR/incentives.jsonl`. `INCENTIVES=off` stops
the rounds.

## How Coingecko API is used

CoinGecko is the data source for everything market-related. The app uses these Pro API endpoints:

| Endpoint | Used for |
| --- | --- |
| `/onchain/pools/megafilter` | The listed pools holding at least $100K behind Market today and All pools, and All pools below that: pools on every Solana DEX, filtered and sorted server-side |
| `/onchain/search/pools` | Search by token, pair or pool address |
| `/onchain/networks/solana/pools/{address}` | Pool page: price, TVL, volume by window, buy and sell volume, reserve composition |
| `/onchain/networks/solana/pools/{address}/info?include=pool` | Token health: holders, top-10 share, mint and freeze authority, GeckoTerminal score; and the pool's GeckoTerminal votes (as shares) and suspicious reports |
| `/onchain/networks/solana/pools/{address}/ohlcv/{timeframe}` | Candles for charts, backtests and forecasts: 5-minute, 15-minute and hourly, in pool price and in USD |
| `/onchain/networks/solana/pools/{address}/trades` | Recent trades: flow concentration, the trade tape, and liquidity implied by price impact |
| `/onchain/networks/solana/pools/{address}/trades/range` | Past trades, to estimate what the pool's liquidity was on each sampled day of a backtest |
| `/onchain/networks/solana/tokens/{mint}/pools` | Every pool of each tokenized stock token, and the same pair on other venues |
| `/exchanges/{id}/tickers?depth=true` | 2% depth, as a rough second opinion on liquidity |
| `/exchanges/{id}`, `/exchanges/{id}/volume_chart` | Protocols page: 30 days of daily volume per Solana venue (reported in BTC) |
| `/coins/bitcoin/market_chart` | Each day's BTC price, to turn that venue volume into dollars |
| `/rwas/markets`, `/rwas/{id}` | The tokenized stock, ETF and commodity universe and its Solana mints |
| `/derivatives?rwa_ids=` | Reference price (perpetual index), funding rate and open interest for each stock |
| `/derivatives?coin_ids=` | Perpetuals on a pool's base token: funding, open interest and basis, as hedging information |
| `/key` | Credit usage shown in the header |

Two things are derived from CoinGecko data rather than read from it:

- **Past pool liquidity.** CoinGecko has no history of active liquidity. We infer it from trades: on a
  constant-liquidity curve, net quote flow divided by the change in the square root of price is the
  liquidity. Checked against liquidity read on chain, it came out at 0.95x (Orca SOL/USDC),
  0.99x (Raydium CLMM SOL/USDC), 1.08x and 1.01x (two Meteora DAMM v2 pools).
- **Stock sessions.** Hourly candles are grouped into the New York regular session, extended hours,
  overnight and weekend, to show when a stock pool trades and how far it gaps.

## How Solana is used

Every pool in the app is a Solana DEX pool, and the app reads Solana directly for what market data
cannot say:

- **Which program owns the pool.** `getMultipleAccounts` on the pool address gives the owner
  program, which decides the LP model. Recognised: Orca Whirlpool, Raydium CLMM, Raydium CPMM,
  Raydium AMM v4, Byreal, PancakeSwap v3, Meteora DLMM, Meteora DLMM Pro, Meteora DAMM v2,
  PumpSwap. Pools owned by proprietary market makers (HumidiFi, ZeroFi, Hadron), order books
  (Manifest) and bonding curves (pump.fun, Raydium LaunchLab, Meteora DBC) are labelled as not open
  to LPs, so nobody backtests a pool they cannot enter.
- **Fee tier and LP share.** Decoded from the pool account and, where the venue keeps them there,
  its config account. CoinGecko's `pool_fee_percentage` is empty for nearly all Solana pools.
- **Active liquidity and price.** Decoded for tick-based pools. A decoder is only trusted when the
  account's two mints match CoinGecko's tokens and its price is within 3% of CoinGecko's; otherwise
  the on-chain figures are withheld and the page says so.
- **Wallet positions.** `getTokenAccountsByOwner` (SPL Token and Token-2022) finds position NFTs;
  each is looked up at its program address `["position", mint]` under Orca, Raydium CLMM, Byreal,
  PancakeSwap v3 and Meteora DAMM v2. Meteora DLMM positions are found with `getProgramAccounts`
  on the owner field, and valued bin by bin from the pair's bin arrays. LP tokens are recognised by
  their mint authority (Raydium's two authorities; a PumpSwap pool is its own LP mint's authority)
  and valued against the pool's LP supply. Layouts were taken from each program's source and checked
  on live accounts: LP-token positions came within 0.5% of the same share of CoinGecko's TVL, and
  every decoded pool price within 0.3% of CoinGecko's.
- **Moving an Orca position.** `lib/move.ts` encodes four Whirlpool instructions from the
  program's source (orca-so/whirlpools at cc683ec): `decrease_liquidity_v2`, `swap_v2`,
  `reposition_liquidity_v2` and `increase_liquidity_by_token_amounts_v2`, in one legacy transaction
  whose only signer is the owner. Each step carries its own floor, 0.3% from the prepared figures:
  the least the old range must pay, the least the swap must return, and price bounds on the
  deposit. A price that runs further fails the whole transaction and changes nothing.
  `simulateTransaction` runs it against the live accounts and returns the pool, the position and
  the wallet's token accounts as they would be afterwards; the figures on the page are read from
  those. Each attempt plans on a read of the pool taken just before its simulation, and when more
  than 0.6% would be left loose the move is planned again, twice at most, on the depth the
  simulated swap met.
- **Validation.** `scripts/validate.ts` reads each pool's fee-growth counter twice and compares the
  true LP fee income in between with what the model predicts from CoinGecko trades.
- **LP incentives.** Campaigns run on Kamino's farms program
  (`FarmsPZpWu9i7Kky8tPN37rs2TpmMrAZrC7S7vJa91Hr`; audited by OtterSec and Offside Labs; upgrades
  need 5 of 10 signers and wait a day) in its delegated mode. The sponsor signs two transactions:
  the first makes a global config of its own and the farm, names tooLPin's key as the farm's
  delegate and opens harvesting to anyone; the second adds the reward, deposits it, sets a
  three-point curve (nothing, the rate from start to end, nothing), sends the SOL for LP entries'
  rent and tooLPin's fees to tooLPin's key, and carries a memo naming the pool and the addresses
  left out. The server reads the campaign back from that transaction. Every 10 minutes
  `lib/shares.ts` measures who holds the pool's liquidity at the price. A reading is used only
  when the positions found add up to the pool's own total and the price did not move while reading;
  otherwise it is read again, up to three times. Addresses no one can sign for (off the ed25519
  curve: vaults, lockers) are left out, because no one could claim for them. tooLPin's key then
  sets each LP's stake with `set_stake_delegated`, making an entry for a new LP first. The farm
  splits the stream by stake. A harvest can only pay the LP's own associated token account, and
  `reward_user_once` (a delegate's manual payout) is refused at registration. The delegate key
  cannot move the reward; the sponsor stays the farm's admin and can replace the key.

## Checking the numbers

Checks run on 2026-12-05, all reproducible:

| Check | Result |
| --- | --- |
| Model against on-chain fee growth, 5-minute window, 4 pools | Model / chain between 0.988 and 1.009 (Orca SOL/USDC, Orca cbBTC/USDC, Raydium CLMM SOL/USDC, Raydium CLMM USD1/USDC) |
| Same check from `scripts/validate.ts`, 2-minute window | Orca 0.999 and 0.998, Raydium 1.000 and 1.000 |
| CoinGecko candle volume against the sum of its own trades | 1.0000 on two pools |
| CoinGecko 24h volume against the venue's API | Orca within 0.5% (3 pools), Meteora within 1.5% (9 pools). Raydium's API reports 17% to 48% less than CoinGecko (4 pools); the fee-growth check shows the chain agrees with CoinGecko |
| Decoded fee tier against the venue's API | Equal on Orca (3 pools), Raydium (4 pools), Meteora DLMM (3 pools) and Meteora DAMM v2 (5 pools without a fee schedule) |
| Modelled LP fees against Meteora's reported LP fees, DAMM v2 | Within 2% on 3 pools |
| Move transaction for an Orca position, simulated on mainnet on 2026-12-07 | 28 of 28 prepared for 4 real SOL/USDC positions worth $244 to $67,752 (one in range, one above the price, two below) at their own width and at ±0.5% to ±30%: 1,026 to 1,139 of the 1,232 bytes a transaction may be, swap cost 0.007% to 0.073% of the position, 0.2% to 0.6% of the value left loose in the wallet |

The fee-growth rows test all the inputs together. The counter is the venue's own record of fees
per unit of liquidity, so a match means volume, fee tier, LP share and liquidity are all right.

Where the simple model is known to be wrong, the app corrects it and says so:

- **Meteora DLMM** charges a variable fee on top of the base fee. Meteora's own lifetime figures
  put LP income at 1.13x to 1.21x the base fee on three pools, and at 1.5x to 2.1x on a volatile
  day. The backtest and forecast start from the pool's lifetime ratio as an editable fee multiplier.
- **Meteora DAMM v2 fee schedules** and **Meteora DLMM Pro** fees are not decoded on chain; the
  pool page takes the current fee from Meteora's API and marks it as such.

### Incentive check

`npm run check:incentives` loads Kamino's farms program as deployed on mainnet into LiteSVM, a local
Solana runtime, and runs a campaign on a real pool's measured LPs through `lib/incentives.ts`. A
browser test then repeated create, round, claim for every LP and stop through the site with a test
wallet, with signatures checked. Results on 7 December 2026, Meteora DLMM wXMR/SOL, 700 tokens over
a week:

| Check | Result |
|---|---|
| Each stake's share against the measured share | largest gap 0.0001 percentage points |
| Released after one day | 99,999,999 of a planned 100,000,000 units |
| Released and sitting in LPs' entries | equal, to within 1 unit per LP |
| Each LP's earnings against its share | within 0.07% (rounding on the smallest shares) |
| Claim for every LP | each LP's own token account holds exactly what its entry earned |
| Stop at day 3 | the 395,833,335 units not yet released went back to the sponsor |
| Every unit of the 700,000,000 | to LPs, back to the sponsor, or 8 to 9 units of rounding dust left in the farm |
| Entries' rent | back to the sponsor when the entries closed |
| Sponsor replaces the delegate | tooLPin's next round stops and says so |

## How the results are calculated

- **Rating scales.** Fixed cut-offs for S, A, B, C, D (past the last is F), in
  [lib/rating.ts](lib/rating.ts). Anchors: fees per $1 lost reaches A at break-even; the busiest
  tenth of days is S at twice an even share; volatility is S where a +/-10% range is two typical
  weekly moves wide; the fee kept reaches B where the fee just covers what the next five minutes
  take back. The cut-offs are judgements, set in December 2026 with the measured spread
  in view so that S is within reach on every measure, and stay fixed after that.

  | Measure | S | A | B | C | D |
  | --- | --- | --- | --- | --- | --- |
  | Fees per $1 lost to arbitrage, 90 days | 1.25 | 1.00 | 0.80 | 0.65 | 0.45 |
  | Fee yield over 30 days, pegged pairs | 10% | 5% | 2.5% | 1% | 0.5% |
  | Volume on the busiest tenth of days (at most) | 20% | 25% | 30% | 40% | 55% |
  | Volatility over 90 days, yearly (at most) | 35% | 60% | 80% | 110% | 160% |
  | Furthest from the 3-day norm for 3 hours, pegged pairs (at most) | 0.10% | 0.25% | 0.50% | 1% | 2% |
  | Share of the LP fee left after 5 minutes | 40% | 20% | 0% | -25% | -50% |

- **Flow quality.** Up to 900 trades on each of 30 days are marked against the pool's own price
  five minutes later (median of three one-minute closes): a trader who bought at 101 from a pool
  whose price is 100 afterwards left it 1% ahead. The trade price already contains the swap fee,
  so the volume-weighted result is fee and adverse selection together; the protocol's cut is
  taken off and the rest is divided by the LP fee.
- **Volatility for the rating.** Standard deviation of hourly log returns, after removing bad
  prints: a move of more than eight typical moves that the next close takes straight back.
- **Candles.** CoinGecko prices each trade by its own ratio, so a trade of a few base units prints
  whatever rounding left (29/31 on a pair that trades at 1.000). On a dollar pair such prints sat
  in about three hourly candles in ten and read as wicks of up to 5%. They are taken out before
  anything uses the candles (`tidy` in `lib/engine.ts`): a candle with under $1 traded carries the
  price before it; a close that jumps more than eight typical moves and is back within three
  traded candles is flattened; a high or low reaches at most that band past the open and close.
  The band widens with the square root of the candle's volume over the usual volume, so a crash
  on heavy volume stays as it was: on Orca SOL/USDC every close of the last 90 days is unchanged.
  On Byreal USDT/USDC the 90-day volatility falls from 20% to 3%.

- **Position.** A Uniswap-v3 style range position. Full-range pools are the same model with an
  unbounded range.
- **Fees per candle.** Volume x fee tier x LP share x the share of the candle's high-low span that
  lies inside the range x the position's share of pool liquidity.
- **Rebalancing.** Checked once per candle, at its close. The new range keeps the old width and
  is placed so the position holds the chosen share in the base token; an even split centres it
  on the price. The difference is swapped at the swap cost plus the price impact of that swap
  against the pool's own liquidity, swap size / (L x square root of price). Reinvested fees are
  assumed to arrive half in each token. A reinvestment that would cost more than it adds waits.
- **Suggested strategies.** Each setup is run twice, on the first two thirds of the candles and
  on the last third, starting a fresh position each time. The ranking uses the first run only.
- **Forecast.** A block bootstrap: each simulated hour copies a real hour's return, high-low span
  and fee income per unit of liquidity, in 24-hour runs so that calm and wild stretches stay
  together. The window's average trend is removed, so the forecast has no view on direction.
- **Fees per $1 of arbitrage loss.** Over the last 90 days, fee income per unit of liquidity
  divided by loss-versus-rebalancing per unit of liquidity (squared return x square root of price / 4).
  Below $1, fees did not cover what arbitrage took from LPs at the price.

The maths is in [lib/engine.ts](lib/engine.ts), with no dependencies. The browser, the server and
the tests all load the same compiled module.

## Limits

- Moves are prepared for Orca Whirlpool positions only, swap in the position's own pool, and need
  a range whose tick arrays already exist. The price moves between preparing and landing: inside
  0.3% the move lands with a little left loose in the wallet (0.2% to 0.6% of the value in
  simulation, more the narrower the range and the longer the wait), past it the transaction
  fails. We hold no position to move, so no move has been signed and sent by us: the transactions
  were checked by simulation on mainnet, and the signing step with a stand-in wallet that records
  the bytes it is handed.
- Positions are never moved automatically. That would need custody, or a delegated key limited by
  a program (Arcadia's approach on EVM), and neither is built.
- No incentive campaign has run with real money yet. The flow was checked on Kamino's deployed
  program in LiteSVM, and in the browser against it with a test wallet. The first real attempt, on
  2026-12-08, created its farm and then stopped at the reward, because the wallet held no USDC.
  Since then the site checks the reward and the SOL before anything is signed. If a farm never got
  its reward, the sponsor's next campaign uses it.
- The rent for a campaign's farm, about 0.043 SOL, does not come back, and neither does the rent
  for the settings account a sponsor's first campaign makes, about 0.012 SOL. Kamino's farms
  program has no instruction to close either account. The rent for LP entries does come back.
- Incentive stakes are measured every 10 minutes, so liquidity that comes and goes between rounds is
  not counted, and liquidity there at a round counts until the next. Wallets that hold a position
  NFT are found once per position and kept a day; on a pool with hundreds of in-range NFT positions
  the first round takes minutes on the public RPC. A campaign pays entries only while the SOL sent
  for them lasts; LPs beyond that earn nothing, and the campaign page says how many.
- The entry swap is not charged. Rebalancing happens at candle closes, so a 5-minute candle is the
  finest reaction time, and the forecast is for a passive position only.
- Suggested strategies come from 70 fixed setups over one period of one pool. Testing on the unseen
  third guards against fitting the past, but it does not guarantee future results.
- Meteora DLMM is modelled as a uniform range. Curve and bid-ask shapes are not modelled.
- Cleaning the candles also removes a real spike that returns within three candles on ordinary
  volume, and cuts a real wick to the band. Dollar values use CoinGecko's dollar price for each
  candle, which wobbles by a few tenths of a percent on quiet pools: a drawdown near 1% on a
  dollar pair is inside that noise.
- Past liquidity is inferred from trades at up to 30 sampled days and smoothed. Single samples are
  noisy, which is why every backtest prints the result at half and at double the liquidity.
- PumpSwap's fee is assumed (0.25%, 0.20% to LPs) and marked with an asterisk.
- Fees per $1 lost is not reported for pegged pairs (two dollar tokens, a staked token against its
  base): their price barely moves, and what candles show there is the bounce between ticks. Where a
  pool trades too rarely to sample past liquidity, today's liquidity is held through the period and
  the page says so.
- A rating is an opinion formed from the last 90 days, not advice or a forecast. Its cut-offs are
  judgements, printed with every grade. Grades are deliberately spread: of the 621 listed pools graded on 2026-12-07,
  3 were S, 29 A, 84 B, 135 C, 124 D and 246 F, after a quarter in which prices fell sharply.
  Most F grades are idle pools in the long tail: 156 of them traded under $10,000 that day, and
  104 failed a check, 100 of them for fees under 0.5% a year on their TVL. Another
  51 pools were not rated because their fee tier could not be read, and 84 were graded on three
  dimensions, 82 of them because they had too few trades to mark. Markout uses sampled trades and one-minute candles, so it is an estimate.
- The table of how venues pay LPs comes from their documentation as read in December 2026 and can
  go out of date; fee tier and LP share on a pool page are read from the pool's account instead.
  Opening costs are described, not charged, unless a figure is entered. DLMM's bin shapes (spot,
  curve, bid-ask) are still not modelled, and Meteora farm rates are not shown as a number.
- The cross-venue comparison uses hourly candles, so it is coarser than the pool's own backtest.
- The analyst is a language model choosing which of this site's tools to run. Its figures are the
  tools' own; its reasoning is an opinion from past data and can be wrong. Runs are limited per
  hour, and reopening a result on the pool page can differ slightly as new candles arrive.
- CoinGecko's pool history on Solana starts on 2026-04-30 for the largest pools; affected pools are flagged.
- A stock's reference price is a perpetual's index, not the exchange close. Sessions ignore market holidays.
  A token that trades at more than twice or under half its reference (a split the token did not
  follow, or a different unit) gets no premium.
- A forecast assumes the next days resemble the last 90 in volatility and volume. It is not a prediction of price.

## Built during the hackathon

Everything in this repository was written from 1 December 2026 for this track. The visual language
comes from our team's existing site, [lp.pintool.dev](https://lp.pintool.dev/): the colours, type
and panel styles at the top of `web/style.css`, and the logo's mark and font files in `web/assets`. No
code from that project's data pipeline or backtester is used here. Charts are drawn with
[Chart.js](https://www.chartjs.org/) 4.4.4 (MIT), vendored in `web/vendor`.

## Layout

```
server.ts           HTTP server: static UI and the JSON API. The CoinGecko key stays here.
lib/agent.ts        The analyst: tool definitions, the model loop, the check on its wording
lib/rating.ts       Pool rating: the fixed scales and the measures behind each grade
lib/protocols.ts    How each venue pays its LPs, from the protocols' documentation
lib/cg.ts           CoinGecko client: disk cache, request de-duplication, backoff
lib/chain.ts        Solana pool account decoders, the program registry and program addresses
lib/wallet.ts       A wallet's LP positions, read from position accounts and LP tokens
lib/move.ts         Builds and simulates the transaction that moves an Orca position; signs nothing
lib/open.ts         Builds and simulates the transaction that opens a position on ten venues; never signs for the wallet
lib/share.ts        The preview image drawn for a shared pool link
lib/venue.ts        Venue APIs, used only to cross-check
lib/talk.ts         Pool threads: wallet sign-in, the position stamp, moderation, the append-only file
lib/shares.ts       Each owner's share of a pool's liquidity at the price, checked against the pool's own total
lib/incentives.ts   LP incentives on Kamino farms: the sponsor's transactions, the rounds that set stakes, claims
lib/data.ts         What the UI asks for, assembled from the modules above
lib/engine.ts       LP maths: positions, backtest, forecast, implied liquidity
lib/types.ts        Shapes shared by the server and the browser
web/                The UI: HTML, CSS and TypeScript modules, no framework and no bundler
scripts/validate.ts Model against on-chain fee growth
scripts/incentives-check.mjs  A whole incentive campaign on Kamino's deployed program, in LiteSVM
test/               Unit tests: LP maths, decoders, rating, the analyst's checks, threads, incentives
dist/               Compiler output (not committed)
```

Market data by [CoinGecko](https://www.coingecko.com/en/api). Not financial advice.
