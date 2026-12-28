// The grader's entrypoint: hands over PREDICTED.json, byte for byte, and nothing else.
// The trading itself runs on the entrant's own machine from src/bot.mjs; this sandbox has no network and no key.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const from: string = join(process.env.MAKEFUN_BOT_DIR ?? '/bot', 'PREDICTED.json');
const to: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

type Bind = { handle?: string; order?: { client_order_id?: string }; receipt?: { client_order_id?: string; signature?: string } };

/** What makes the file worthless to the scorer, or null when it is a signed bind receipt. */
function problem(bind: Bind): string | null {
  if (!bind.handle) return 'it names no agent';
  if (!/^mf1:[a-z2-7]{40}$/.test(bind.order?.client_order_id ?? '')) return 'its order carries no bind nonce';
  if (bind.receipt?.client_order_id !== bind.order?.client_order_id) return 'its receipt is for another order';
  return bind.receipt?.signature ? null : 'its receipt is unsigned';
}

try {
  const bytes: Buffer = readFileSync(from);
  const wrong = problem(JSON.parse(bytes.toString('utf8')) as Bind);
  if (wrong !== null) throw new Error(wrong);
  mkdirSync(to, { recursive: true });
  writeFileSync(join(to, 'PREDICTED.json'), bytes);
} catch (err) {
  console.error(`PREDICTED.json was not handed over: ${(err as Error).message}`);
  process.exitCode = 1;
}
