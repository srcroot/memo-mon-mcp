import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

export interface MemoryConfig {
  warnPct: number;
  criticalPct: number;
  actions: {
    dropCaches: boolean;
    killTopHogs: boolean;
    hogMemoryThresholdMB: number;
    hogMaxKill: number;
    protectedCommands: string[];
  };
}

export interface SwapConfig {
  warnPct: number;
  criticalPct: number;
  actions: { dropCaches: boolean };
}

export interface DiskConfig {
  warnPct: number;
  criticalPct: number;
  paths: string[];
  ignoreMounts: string[];
  actions: {
    dockerPrune: boolean;
    pruneBuildCache: boolean;
    pruneVolumes: boolean;
    pruneStoppedContainers: boolean;
    cleanJournalDays: number;
    cleanTmpDays: number;
    removeOldBackupsKeep: number;
    backupGlob: string;
  };
}

export interface LoadAverageConfig {
  warnPerCpu: number;
  criticalPerCpu: number;
}

export interface NotifyConfig {
  log: boolean;
  desktop: boolean;
  webhookUrl: string;
  cooldownSeconds: number;
}

export interface DaemonConfig {
  pidFile: string;
  logFile: string;
}

export interface ApiConfig {
  enabled: boolean;
  host: string;
  port: number;
}

export interface McpConfig {
  enabled: boolean;
  sessionId: string;
}

export interface MonitorConfig {
  interval: string;
  memory: MemoryConfig;
  swap: SwapConfig;
  disk: DiskConfig;
  loadAverage: LoadAverageConfig;
  notify: NotifyConfig;
  daemon: DaemonConfig;
  api: ApiConfig;
  mcp: McpConfig;
}

const DEFAULT_CONFIG_PATH = resolve(ROOT, 'config', 'monitor.config.json');

export function loadConfig(path: string = DEFAULT_CONFIG_PATH): MonitorConfig {
  if (!existsSync(path)) {
    throw new Error(`Config not found at ${path}`);
  }
  const raw = readFileSync(path, 'utf-8');
  return JSON.parse(raw) as MonitorConfig;
}

export function ensureDir(path: string): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

export { ROOT };
