import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ROOT } from './config.js';

export interface QueuedNotification {
  id: string;
  createdAt: string;
  expiresAt: string;
  level: 'info' | 'warn' | 'critical';
  resource: 'memory' | 'disk' | 'swap' | 'load' | 'docker';
  title: string;
  body: string;
  actions: string[];
  suggestions: string[];
  ackedBy: string[];
}

const QUEUE_PATH = resolve(ROOT, 'run', 'notification-queue.json');
const DEFAULT_TTL_MS = 10 * 60 * 1000;

let cache: QueuedNotification[] | null = null;

function load(): QueuedNotification[] {
  if (cache) return cache;
  if (!existsSync(QUEUE_PATH)) {
    cache = [];
    return cache;
  }
  try {
    cache = JSON.parse(readFileSync(QUEUE_PATH, 'utf-8')) as QueuedNotification[];
  } catch {
    cache = [];
  }
  return cache;
}

function persist(): void {
  if (!cache) return;
  const dir = resolve(QUEUE_PATH, '..');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(QUEUE_PATH, JSON.stringify(cache, null, 2));
}

function purgeExpired(): void {
  const now = Date.now();
  cache = load().filter((n) => Date.parse(n.expiresAt) > now);
  persist();
}

export function enqueue(input: Omit<QueuedNotification, 'id' | 'createdAt' | 'expiresAt' | 'ackedBy'> & { ttlMs?: number }): QueuedNotification {
  purgeExpired();
  const now = new Date();
  const ttl = input.ttlMs ?? DEFAULT_TTL_MS;
  const note: QueuedNotification = {
    id: randomUUID(),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttl).toISOString(),
    level: input.level,
    resource: input.resource,
    title: input.title,
    body: input.body,
    actions: input.actions,
    suggestions: input.suggestions,
    ackedBy: [],
  };
  load().unshift(note);
  if (load().length > 100) load().length = 100;
  persist();
  return note;
}

export function pending(sessionId?: string): QueuedNotification[] {
  purgeExpired();
  if (!sessionId) return [...load()];
  return load().filter((n) => !n.ackedBy.includes(sessionId));
}

export function drain(sessionId: string): QueuedNotification[] {
  purgeExpired();
  const now = Date.now();
  const result: QueuedNotification[] = [];
  for (const n of load()) {
    if (Date.parse(n.expiresAt) <= now) continue;
    if (n.ackedBy.includes(sessionId)) continue;
    n.ackedBy.push(sessionId);
    result.push(n);
  }
  persist();
  return result;
}

export function ack(id: string, sessionId: string): boolean {
  const n = load().find((x) => x.id === id);
  if (!n) return false;
  if (!n.ackedBy.includes(sessionId)) n.ackedBy.push(sessionId);
  persist();
  return true;
}

export function clear(): void {
  cache = [];
  persist();
}

export function size(): number {
  return load().length;
}
