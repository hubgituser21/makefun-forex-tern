// What the bot keeps on this machine, all of it under state/ and none of it in git:
// its state, its log, the HALT flag, and a port that says one copy is already running.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLAN } from './plan.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const STATE_DIR = process.env.TERN_STATE_DIR ? resolve(process.env.TERN_STATE_DIR) : join(ROOT, 'state');
export const HALT_FILE = join(STATE_DIR, 'HALT');

/** The state file, replaced whole at every save so a crash leaves the old one or the new one, never half of one. */
export function makeStore(file = join(STATE_DIR, 'bot.json')) {
  mkdirSync(dirname(file), { recursive: true });
  return {
    load() {
      for (const name of [file, `${file}.bak`]) {
        try {
          return JSON.parse(readFileSync(name, 'utf8'));
        } catch {
          // Missing or damaged: try the copy, then start clean and let the venue tell the rest.
        }
      }
      return null;
    },
    save(state) {
      const text = JSON.stringify(state, null, 1);
      writeFileSync(`${file}.tmp`, text);
      try {
        renameSync(`${file}.tmp`, file);
      } catch {
        // Windows refuses the rename while a scanner holds the file.
        writeFileSync(file, text);
      }
      writeFileSync(`${file}.bak`, text);
    },
  };
}

const BANNER = `${PLAN.name}\n`;
const PORT = Number(process.env.TERN_LOCK_PORT ?? PLAN.lockPort);

/** Holds a local port for as long as the process lives. Null when another copy already holds it. */
export async function claimLock() {
  for (let port = PORT; port < PORT + 5; port++) {
    const server = await new Promise((done) => {
      const s = createServer((c) => c.on('error', () => {}).end(BANNER));
      s.once('error', () => done(null));
      s.listen({ host: '127.0.0.1', port, exclusive: true }, () => done(s));
    });
    if (server) {
      server.unref();
      return server;
    }
    const who = await new Promise((done) => {
      let text = '';
      const c = createConnection({ host: '127.0.0.1', port });
      c.setTimeout(1500, () => c.destroy());
      c.on('data', (d) => (text += d)).on('error', () => {}).on('close', () => done(text));
    });
    if (who === BANNER) return null;
    // Some other program has this port: try the next.
  }
  throw new Error('No free local port for the single-copy lock');
}

/** The commit checked out here, and whether the files that run differ from it. */
export function checkout() {
  const git = (...args) => execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' }).trim();
  return { sha: git('rev-parse', 'HEAD'), dirty: git('status', '--porcelain', '--', 'src', 'tools', 'PREDICTED.json') !== '' };
}

/** A sleep that ends early, by throwing, once the HALT flag appears. */
export async function sleepUnlessHalted(ms) {
  const until = Date.now() + ms;
  for (;;) {
    if (existsSync(HALT_FILE)) throw Object.assign(new Error('HALT'), { stopNow: true });
    const left = until - Date.now();
    if (left <= 0) return;
    await new Promise((r) => setTimeout(r, Math.min(left, 1000)));
  }
}
