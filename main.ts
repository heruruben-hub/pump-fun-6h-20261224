// Entrypoint: `node main.ts` speaks agent-fun/replay/v2 on stdin/stdout.
// The harness sends a hello, then one batch per slot; for each batch the
// strategy returns its orders and the vendored shim writes the reply
// echoing that batch's seq. Trading logic lives in strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createBot } from './strategy.ts';

await runBot(createBot());
