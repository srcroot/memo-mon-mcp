import { execSync, spawn } from 'node:child_process';
import { Logger } from '../logger.js';

export interface ActionResult {
  ok: boolean;
  action: string;
  message: string;
  reclaimedBytes?: number;
}

const run = (cmd: string, log: Logger, opts: { timeoutMs?: number; sudo?: boolean } = {}): { ok: boolean; stdout: string; stderr: string } => {
  const final = opts.sudo ? `sudo -n ${cmd}` : cmd;
  try {
    const out = execSync(final, {
      encoding: 'utf-8',
      timeout: opts.timeoutMs ?? 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: out, stderr: '' };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message: string };
    log.debug({ cmd: final, err: e.message, stderr: e.stderr }, 'command failed');
    return { ok: false, stdout: e.stdout || '', stderr: e.stderr || e.message };
  }
};

export async function dropPageCaches(log: Logger): Promise<ActionResult> {
  log.info('dropping page cache (needs root)…');
  const before = readMemInfo(log);
  const r = run('sh -c "sync && echo 3 > /proc/sys/vm/drop_caches"', log, { timeoutMs: 5000, sudo: true });
  if (!r.ok) {
    return { ok: false, action: 'dropCaches', message: r.stderr.trim() || 'failed (likely no root)' };
  }
  const after = readMemInfo(log);
  const reclaimed = Math.max(0, before.availableBytes - after.availableBytes);
  return { ok: true, action: 'dropCaches', message: 'page cache dropped', reclaimedBytes: reclaimed };
}

function readMemInfo(_log: Logger): { availableBytes: number } {
  try {
    const raw = execSync('cat /proc/meminfo', { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = raw.match(/MemAvailable:\s*(\d+)\s*kB/);
    return { availableBytes: m ? parseInt(m[1], 10) * 1024 : 0 };
  } catch {
    return { availableBytes: 0 };
  }
}

export async function killTopMemoryHogs(
  log: Logger,
  thresholdMB: number,
  maxKill: number,
  candidates: Array<{ pid: number; name: string; memRssMB: number; cmd: string }>,
): Promise<ActionResult> {
  const targets = candidates
    .filter((p) => p.memRssMB >= thresholdMB)
    .slice(0, maxKill);

  if (targets.length === 0) {
    return { ok: true, action: 'killHogs', message: 'no qualifying hogs' };
  }

  const killed: string[] = [];
  for (const t of targets) {
    log.warn({ pid: t.pid, name: t.name, mb: t.memRssMB, cmd: t.cmd }, 'killing memory hog');
    try {
      process.kill(t.pid, 'SIGTERM');
      killed.push(`${t.name}(${t.pid})`);
    } catch (err) {
      const e = err as { message: string };
      log.error({ pid: t.pid, err: e.message }, 'kill failed');
    }
  }
  return {
    ok: killed.length > 0,
    action: 'killHogs',
    message: killed.length ? `killed ${killed.join(', ')}` : 'kill failed for all targets',
  };
}

export async function journalVacuum(days: number, log: Logger): Promise<ActionResult> {
  log.info({ days }, 'journal vacuum');
  const r = run(`journalctl --vacuum-time=${days}d`, log, { timeoutMs: 60_000, sudo: true });
  if (!r.ok) return { ok: false, action: 'journalVacuum', message: r.stderr.trim() || 'failed' };
  return { ok: true, action: 'journalVacuum', message: r.stdout.trim().split('\n').pop() || 'vacuumed' };
}

export async function cleanTmp(days: number, log: Logger): Promise<ActionResult> {
  log.info({ days }, 'cleaning /tmp old files');
  const r = run(`find /tmp -type f -atime +${days} -delete 2>/dev/null; true`, log, { timeoutMs: 60_000 });
  if (!r.ok) return { ok: false, action: 'cleanTmp', message: r.stderr.trim() || 'failed' };
  return { ok: true, action: 'cleanTmp', message: `cleaned files older than ${days}d in /tmp` };
}

export async function removeOldBackups(toDelete: string[], log: Logger): Promise<ActionResult> {
  if (toDelete.length === 0) return { ok: true, action: 'removeOldBackups', message: 'nothing to remove' };
  let reclaimed = 0;
  for (const f of toDelete) {
    try {
      const r = run(`rm -f "${f}"`, log);
      if (r.ok) {
        const size = parseInt(execSync(`stat -c %s "${f}" 2>/dev/null || echo 0`, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(), 10) || 0;
        reclaimed += size;
      }
    } catch (err) {
      const e = err as { message: string };
      log.warn({ file: f, err: e.message }, 'failed to stat removed file (already gone?)');
    }
  }
  return { ok: true, action: 'removeOldBackups', message: `removed ${toDelete.length} backup(s)`, reclaimedBytes: reclaimed };
}
