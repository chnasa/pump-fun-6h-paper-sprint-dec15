// Entry point: hand the Quiet Pyramid strategy to the kit shim, which owns
// the wire protocol. Run by the grader as `node main.ts`.
import { runBot } from './vendor/makefun-bot.ts';
import { makeStrategy } from './strategy.ts';

await runBot(makeStrategy());
