// SECONDWAVE — selective second-wave momentum for the pump.fun replay.
// The grader runs `node /bot/main.ts`; strategy.ts holds the logic and vendor/makefun-bot.ts is
// the kit's SDK shim, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
