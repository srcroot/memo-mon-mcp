import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from './config.js';

export interface MonitorState {
  lastMemoryWarnAt?: string;
  lastMemoryCriticalAt?: string;
  lastDiskWarnAt?: string;
  lastDiskCriticalAt?: string;
  lastCleanups: Array<{ at: string; kind: string; result: string }>;
}

const STATE_PATH = resolve(ROOT, 'run', 'monitor.state.json');

const EMPTY: MonitorState = { lastCleanups: [] };

export function readState(): MonitorState {
  if (!existsSync(STATE_PATH)) return { ...EMPTY };
  try {
    return JSON.parse(readFileSync(STATE_PATH, 'utf-8')) as MonitorState;
  } catch {
    return { ...EMPTY };
  }
}

export function writeState(state: MonitorState): void {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

export function recordCleanup(state: MonitorState, kind: string, result: string): MonitorState {
  state.lastCleanups = state.lastCleanups || [];
  state.lastCleanups.unshift({ at: new Date().toISOString(), kind, result });
  if (state.lastCleanups.length > 50) state.lastCleanups.length = 50;
  return state;
}
