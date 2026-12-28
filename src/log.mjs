// One log for the console and for state/*.log. Nothing secret may reach either:
// every line passes through scrub() first.

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const hidden = new Set();

/** Registers an exact value (the API key, an account id) that must never be printed. */
export function hide(value) {
  if (typeof value === 'string' && value.length >= 6) hidden.add(value);
}

export function scrub(text) {
  let out = String(text);
  for (const value of hidden) out = out.replaceAll(value, '[hidden]');
  return out
    .replace(/Bearer\s+[^\s"',}]+/gi, 'Bearer [hidden]')
    .replace(/\bct_[A-Za-z0-9]+_[A-Za-z0-9_-]{6,}/g, '[hidden]')
    .replace(/\baf_[A-Za-z0-9_-]{8,}/g, '[hidden]')
    .replace(/("?user_id"?\s*[:=]\s*)"?[^\s",}]+"?/gi, '$1[hidden]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[hidden]');
}

/** Clock time in Jakarta (UTC+7, no daylight saving), as MM-DD HH:MM:SS. */
export function wib(ms) {
  return new Date(ms + 7 * 3600_000).toISOString().slice(5, 19).replace('T', ' ');
}

export function makeLog({ file = null, now = Date.now, echo = true } = {}) {
  if (file) mkdirSync(dirname(file), { recursive: true });
  return (text) => {
    const line = `[${wib(now())} WIB] ${scrub(text)}`;
    if (echo) console.log(line);
    if (file) {
      try {
        appendFileSync(file, `${line}\n`, 'utf8');
      } catch {
        // A full disk or a locked file must not stop the bot.
      }
    }
  };
}
