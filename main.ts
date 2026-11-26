// Steady Drip, rewritten: a Sharpe-tuned paper bot for the pump.fun bonding-curve replay.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the SDK shim is
// the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { buildStrategy, DEFAULT_TUNE } from './strategy.ts';

await runBot(buildStrategy(DEFAULT_TUNE));
