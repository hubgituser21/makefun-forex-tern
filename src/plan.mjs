// What makes this agent itself. Its sibling runs the same code with another plan, so the two never take the same
// bet for the same reason. Fixed before the first trade, like every number in rules.mjs.

export const PLAN = Object.freeze({
  letter: 'B',
  name: 'Shearwater Trend Desk',
  rank: 1, // which pair, counted from the most volatile: 0 the first, 1 the second, 2 the third
  follow: true, // true: with the last 24 hours' move; false: against it
  waitMinutes: 2, // how long it waits before asking Yahoo, so agents on one machine never ask in the same minute
  lockPort: 47931, // one port per agent: a second copy of this one refuses to start, its siblings do not mind
});
