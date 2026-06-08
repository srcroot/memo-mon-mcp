import { execSync } from 'node:child_process';
import { Logger } from '../logger.js';
import type { DockerSnapshot } from '../collectors/disk.js';
import type { ActionResult } from './cleanup.js';

const run = (cmd: string, log: Logger, timeoutMs = 60_000): { ok: boolean; stdout: string; stderr: string } => {
  try {
    const out = execSync(cmd, { encoding: 'utf-8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, stdout: out, stderr: '' };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message: string };
    log.debug({ cmd, err: e.message, stderr: e.stderr }, 'docker cmd failed');
    return { ok: false, stdout: e.stdout || '', stderr: e.stderr || e.message };
  }
};

export async function dockerPruneImages(log: Logger): Promise<ActionResult> {
  log.info('docker image prune -af');
  const r = run('docker image prune -af', log, 120_000);
  if (!r.ok) return { ok: false, action: 'dockerPruneImages', message: r.stderr.trim() || 'failed' };
  const reclaimed = parseReclaimed(r.stdout);
  return { ok: true, action: 'dockerPruneImages', message: 'pruned unused images', reclaimedBytes: reclaimed };
}

export async function dockerPruneStopped(log: Logger): Promise<ActionResult> {
  log.info('docker container prune -f');
  const r = run('docker container prune -f', log, 60_000);
  if (!r.ok) return { ok: false, action: 'dockerPruneStopped', message: r.stderr.trim() || 'failed' };
  return { ok: true, action: 'dockerPruneStopped', message: 'pruned stopped containers' };
}

export async function dockerPruneBuildCache(log: Logger): Promise<ActionResult> {
  log.info('docker builder prune -af');
  const r = run('docker builder prune -af', log, 180_000);
  if (!r.ok) return { ok: false, action: 'dockerPruneBuildCache', message: r.stderr.trim() || 'failed' };
  const reclaimed = parseReclaimed(r.stdout);
  return { ok: true, action: 'dockerPruneBuildCache', message: 'pruned build cache', reclaimedBytes: reclaimed };
}

export async function dockerPruneVolumes(log: Logger): Promise<ActionResult> {
  log.info('docker volume prune -f');
  const r = run('docker volume prune -f', log, 60_000);
  if (!r.ok) return { ok: false, action: 'dockerPruneVolumes', message: r.stderr.trim() || 'failed' };
  return { ok: true, action: 'dockerPruneVolumes', message: 'pruned unused volumes' };
}

export function dockerSnapshot(log: Logger): DockerSnapshot | undefined {
  try {
    const raw = execSync('docker system df --format "{{.Type}}|{{.TotalCount}}|{{.Size}}|{{.Reclaimable}}"', {
      encoding: 'utf-8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!raw) return undefined;
    const out: DockerSnapshot = {
      imagesCount: 0, imagesSize: 0, imagesReclaimable: 0,
      containersCount: 0, containersReclaimable: 0,
      volumesCount: 0,
      buildCacheSize: 0, buildCacheReclaimable: 0,
      totalUsed: 0, totalReclaimable: 0,
    };
    for (const line of raw.split('\n')) {
      const [type, count, size, reclaim] = line.split('|');
      const c = parseInt(count || '0', 10) || 0;
      const s = parseBytes(size || '0B');
      const r = parseBytes(reclaim || '0B');
      out.totalUsed += s;
      out.totalReclaimable += r;
      if (type === 'Images') { out.imagesCount = c; out.imagesSize = s; out.imagesReclaimable = r; }
      else if (type === 'Containers') { out.containersCount = c; out.containersReclaimable = r; }
      else if (type === 'Local Volumes') { out.volumesCount = c; }
      else if (type === 'Build Cache') { out.buildCacheSize = s; out.buildCacheReclaimable = r; }
    }
    return out;
  } catch {
    return undefined;
  }
}

function parseBytes(s: string): number {
  const m = s.trim().match(/^([\d.]+)\s*([KMGT]?B)$/i);
  if (!m) return 0;
  const v = parseFloat(m[1]);
  const mult: Record<string, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
  return Math.round((v || 0) * (mult[m[2].toUpperCase()] || 0));
}

function parseReclaimed(stdout: string): number {
  const m = stdout.match(/Total reclaimed space:\s*([\d.]+\s*[KMGT]?B)/i);
  return m ? parseBytes(m[1]) : 0;
}
