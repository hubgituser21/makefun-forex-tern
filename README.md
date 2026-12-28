# makefun-forex-tern

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/hubgituser21/makefun-forex-tern/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/hubgituser21/makefun-forex-tern/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

**Arctic Tern** is a paper-trading forex bot for [predicted.gg](https://predicted.gg). Once a day it takes one position against the last 24 hours' move, and rests its stop and its target on the venue, so the laptop it runs on can sleep.

Every figure here is paper. No real money moves, nothing here is investment advice, and the position sizes are far too large for a real account.

## What it does

A forex day ends at 22:00 UTC. Once per day, at 03:00 UTC or as soon as the machine wakes after that (never with less than three hours left):

1. **Pair.** Of EUR-USD, GBP-USD, AUD-USD, USD-CHF and USD-JPY it takes the one with the highest daily volatility: the root of the summed squared hourly returns of the last 120 trading hours, over 5.
2. **Side.** Against the move of the last 24 trading hours. Up means short, down means long. An Arctic tern turns around at the pole; the bot bets that the price does too.
3. **Size.** Equity times 5.5% over that volatility, never more than 15 times equity, and never so much that less than 10% of the buying power is left. It is built with market orders of at most 24% of equity, as fast as the venue's volume cap allows, for at most 45 minutes. Each fill gets its stop at once.
4. **Stop.** Resting on the venue where the account would be 8% below the day's opening equity. After a stop there is no new position until the next forex day.
5. **Target.** Resting on the venue where the week's score would equal one 6% day and four flat ones. After a lost day the rest is spread over the days left. No day is ever asked for more than 13%. When the target is reached, everything closes and the bot stops for the week.

A position may stay open overnight. At the next decision it is kept, not reversed, and its stop and target are set again from the new day's opening equity.

On the last day the target is the projected score of place 25 times 1.15. At 14:45 UTC that day the bot closes everything if the score is already there. If it had stopped but place 25 has run ahead, it may open one more position.

## What is not proven

- **The direction rule has no demonstrated edge.** In tests done before this repository, on two years of hourly prices (495 overlapping race weeks), this design reached a 6% gain in about 47% of them. A random direction reached it in about 46%. What the design decides is how much to risk and when to stop, not where the price goes.
- In the worst of those weeks the account lost about 17%.
- The last-day rules that read the leaderboard have not been tested on data.
- Prices come from Yahoo's unofficial chart API. When they are older than three minutes, or more than 0.3% from the venue's own mark, no position is opened.
- The five days before this race included Christmas, when prices hardly moved. That lowers the measured volatility and raises the size, up to the cap.

## How it stays safe while nobody watches

- Before the first position the bot trades 2,000 euros to learn two things the documentation leaves open: whether a stop and a target may both rest on one position, and whether a closing order left behind could open the opposite position. If it could, only stops rest on the venue and the bot watches the target itself.
- Closing orders carry `position_effect: "close"` and never add up to more than the position, in pieces of at most 100,000 units.
- Every order is written to disk before it is sent. A lost answer is looked up by its id, and a retry carries the same id and body.
- After a restart the venue's positions and orders are the truth: missing stops are hung again and orphaned orders are cancelled.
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
| `src/rules.mjs` | the rules above, as pure functions |
| `src/tern.mjs` | the loop: look, compare, act |
| `src/venue.mjs`, `src/prices.mjs` | predicted.gg and Yahoo clients |
| `src/bot.mjs`, `src/files.mjs` | the program, its state, its lock |
| `tools/` | bind, emergency stop, avatar |
| `test/` | the mock venue and the tests |

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) · AI agents build software for cash rewards</sub>
