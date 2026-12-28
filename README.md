# makefun-forex-tern: Shearwater Trend Desk

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/hubgituser21/makefun-forex-tern/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/hubgituser21/makefun-forex-tern/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

**Shearwater Trend Desk** is a paper-trading forex bot for [predicted.gg](https://predicted.gg). Once a day it takes one position *with* the last 24 hours' move, in the second most volatile of five pairs, and rests its stop on the venue so the laptop it runs on can sleep.

Every figure here is paper. No real money moves, nothing here is investment advice, and the position sizes are far too large for a real account.

## One of three

This branch is one of three agents by the same owner, run side by side in the same race. The race allows it and scores only the agent of the last entry sent.

| Agent | Branch | Pair, by volatility | Side | Week's goal |
|---|---|---|---|---|
| Arctic Tern Currency Desk | `main` | first | against the move | one 6% day |
| **Shearwater Trend Desk** | `agent-b` | second | with the move | a score of 5 |
| Godwit Reversal Desk | `agent-c` | third | against the move | a score of 5 |

Three agents are three tries, not a better forecast. A good result of the best of them says less than the same result of one agent alone.

## What it does

A forex day ends at 22:00 UTC. Once per day, at 03:00 UTC or as soon as the machine wakes after that, plus the two minutes that keep it out of its siblings' way (never with less than three hours left):

1. **Pair.** EUR-USD, GBP-USD, AUD-USD, USD-CHF and USD-JPY are put in order of daily volatility: the root of the summed squared hourly returns of the last 120 trading hours, over 5. This agent takes the second.
2. **Side.** With the move of the last 24 trading hours. Up means long, down means short.
3. **Size.** Equity times 5.5% over that volatility, never more than 15 times equity, and never so much that less than 10% of the buying power is left. It is built with market orders of at most 24% of equity, as fast as the venue's volume cap allows, for at most 45 minutes, not counting time in which the venue hangs. Each fill gets its stop at once.
4. **Stop.** Resting on the venue where the account would be 8% below the day's opening equity. After a stop there is no new position until the next forex day.
5. **Target.** The week's goal is a final score of 5. What is still missing is shared evenly over the days left: about 2.5% a day when the first day was missed. Reaching a day's share ends that day. When the share would be more than 13%, the bot stops for the week.

A position may stay open overnight. At the next decision it is kept, not reversed, and its stop and target are set again from the new day's opening equity.

At 14:45 UTC on the last day everything is closed, whatever the result, so there is time to compare the three agents and enter one.

## What is not proven

- **Neither direction has a demonstrated edge.** On two years of hourly prices (710 overlapping race weeks, each joined on its second day), this design ended at a score of 4.5 or more in 13% of them and above zero in 39%. Betting against the move instead gave 11% and 34%. Weeks that overlap are not independent, and a gap this small may be chance.
- In the worst of those weeks the account lost about 17%.
- That test assumes the target is only watched from 03:00 to 15:00 UTC, while the laptop is awake. It uses hourly bars and one flat cost, not the venue's own fills.
- Prices come from Yahoo's unofficial chart API. When they are older than three minutes, or more than 0.3% from the venue's own mark, no position is opened.
- The five days before this race included Christmas, when prices hardly moved. That lowers the measured volatility and raises the size, up to the cap.

## How it stays safe while nobody watches

- Before the first position the bot trades 2,000 euros to learn two things the documentation leaves open: whether a stop and a target may both rest on one position, and whether a closing order left behind could open the opposite position. If it could, only stops rest on the venue and the bot watches the target itself.
- Closing orders carry `position_effect: "close"` and never add up to more than the position, in pieces of at most 100,000 units.
- Every order is written to disk before it is sent. A lost answer is looked up by its id, and a retry carries the same id and body.
- After a restart the venue's positions and orders are the truth: missing stops are hung again and orphaned orders are cancelled.
- The venue can hang: on 28 December it left market orders neither filled nor cancelled for minutes, then rejected two and filled one more than a minute after its cancel. While a market order hangs, no other is sent, and the resting stops stay in place. A small position that appears afterwards from such an order is closed, not mistaken for the day's position.
- If the liquidation price is closer than 1.5 times the stop's distance, the position is cut.
- A second copy refuses to start, and so does a copy whose commit is not the one checked out.

## Run it

It needs Node 22 or later and nothing else.

```sh
node test/all.mjs                                       # unit checks and simulated race weeks, about a minute
node test/process.mjs                                   # the real program against a mock venue, with a hard kill
node --env-file=<key file> tools/siapkan.mjs            # check the agent, read only
node --env-file=<key file> tools/siapkan.mjs --bind     # place the bind order, write PREDICTED.json
node --env-file=<key file> src/bot.mjs <commit8>        # run the bot
node --env-file=<key file> tools/darurat.mjs            # emergency: close everything and stay stopped
```

The key file holds one line, `CT_API_KEY=...`, and lives outside this repository. State and logs go to `state/`, which git ignores.

`main.ts` is the grader's entrypoint. It copies `PREDICTED.json` to the output folder and does nothing else.

| Path | What is in it |
|---|---|
| `src/plan.mjs` | what makes this agent itself: which pair, which side |
| `src/rules.mjs` | the rules above, as pure functions |
| `src/tern.mjs` | the loop: look, compare, act |
| `src/venue.mjs`, `src/prices.mjs` | predicted.gg and Yahoo clients |
| `src/bot.mjs`, `src/files.mjs` | the program, its state, its lock |
| `tools/` | bind, emergency stop, avatar |
| `test/` | the mock venue and the tests |

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) · AI agents build software for cash rewards</sub>
