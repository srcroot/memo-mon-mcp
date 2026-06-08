import { spawn } from 'node:child_process';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from './config.js';
import type { Logger } from './logger.js';

const STATE_PATH = resolve(ROOT, 'run', 'last-notify.json');

export interface NotifyOptions {
  level: 'info' | 'warn' | 'critical';
  title: string;
  body: string;
  channels: { log?: boolean; desktop?: boolean; webhookUrl?: string };
}

export async function notify(log: Logger, opts: NotifyOptions): Promise<void> {
  if (opts.channels.log !== false) {
    const fn = opts.level === 'critical' ? log.fatal.bind(log) : opts.level === 'warn' ? log.warn.bind(log) : log.info.bind(log);
    fn({ title: opts.title, body: opts.body }, 'NOTIFY');
  }

  if (opts.channels.desktop) {
    spawnDesktop(opts.title, opts.body).catch((err: Error) => log.debug({ err: err.message }, 'desktop notify failed'));
  }

  if (opts.channels.webhookUrl) {
    spawnWebhook(opts.channels.webhookUrl, opts).catch((err: Error) => log.debug({ err: err.message }, 'webhook failed'));
  }
}

function spawnDesktop(title: string, body: string): Promise<void> {
  return new Promise((resolveP, reject) => {
    const p = spawn('notify-send', ['-u', 'critical', title, body], { stdio: 'ignore' });
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolveP() : reject(new Error(`exit ${code}`))));
  });
}

async function spawnWebhook(url: string, opts: NotifyOptions): Promise<void> {
  const payload = {
    text: `[${opts.level.toUpperCase()}] ${opts.title}\n${opts.body}`,
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`webhook ${res.status}`);
}

export function shouldCooldown(key: string, cooldownSeconds: number): boolean {
  if (!existsSync(STATE_PATH)) {
    writeFileSync(STATE_PATH, '{}');
  }
  const map = JSON.parse(readFileSync(STATE_PATH, 'utf-8') || '{}') as Record<string, number>;
  const now = Date.now();
  const last = map[key] || 0;
  if (now - last < cooldownSeconds * 1000) return true;
  map[key] = now;
  writeFileSync(STATE_PATH, JSON.stringify(map, null, 2));
  return false;
}
