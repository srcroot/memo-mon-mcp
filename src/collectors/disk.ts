import { readdirSync, statSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import { execSync } from 'node:child_process';
import si from 'systeminformation';

export interface DiskMount {
  mount: string;
  fsType: string;
  sizeBytes: number;
  usedBytes: number;
  availableBytes: number;
  usedPct: number;
  requested: boolean;
}

export interface DockerSnapshot {
  imagesCount: number;
  imagesSize: number;
  imagesReclaimable: number;
  containersCount: number;
  containersReclaimable: number;
  volumesCount: number;
  buildCacheSize: number;
  buildCacheReclaimable: number;
  totalUsed: number;
  totalReclaimable: number;
}

export interface DiskSnapshot {
  mounts: DiskMount[];
  docker?: DockerSnapshot;
}

const dockerSystemDf = (): DockerSnapshot | undefined => {
  try {
    const raw = execSync('docker system df --format "{{.Type}}|{{.TotalCount}}|{{.Size}}|{{.Reclaimable}}"', {
      encoding: 'utf-8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!raw) return undefined;
    const out: DockerSnapshot = {
      imagesCount: 0, imagesSize: 0, imagesReclaimable: 0,
      containersCount: 0, containersReclaimable: 0,
      volumesCount: 0, buildCacheSize: 0, buildCacheReclaimable: 0,
      totalUsed: 0, totalReclaimable: 0,
    };
    const parseBytes = (s: string): number => {
      const m = s.trim().match(/^([\d.]+)\s*([KMGT]?B)$/i);
      if (!m) return 0;
      const v = parseFloat(m[1]);
      const mult: Record<string, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4, KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3, TIB: 1024 ** 4 };
      return Math.round((v || 0) * (mult[m[2].toUpperCase()] || 0));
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
};

export async function collectDisk(requestedPaths: string[], ignoreFsTypes: string[]): Promise<DiskSnapshot> {
  const fs = await si.fsSize();
  const ignoreSet = new Set(ignoreFsTypes.map((s) => s.toLowerCase()));
  const mounts: DiskMount[] = [];

  for (const f of fs) {
    if (ignoreSet.has((f.type || '').toLowerCase())) continue;
    const isRequested = requestedPaths.some((p) => f.mount === p || f.mount.startsWith(p));
    mounts.push({
      mount: f.mount,
      fsType: f.type,
      sizeBytes: f.size,
      usedBytes: f.used,
      availableBytes: f.available,
      usedPct: f.use,
      requested: isRequested,
    });
  }

  return {
    mounts: mounts.sort((a, b) => b.usedPct - a.usedPct),
    docker: dockerSystemDf(),
  };
}

export function listBackups(glob: string, keepLast: number): { toDelete: string[]; toKeep: string[] } {
  const dir = resolve(glob, '..');
  const prefix = basename(glob).split('*')[0];
  let entries: string[];
  try {
    entries = readdirSync(dir)
      .filter((f) => f.startsWith(prefix))
      .map((f) => resolve(dir, f))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  } catch {
    return { toDelete: [], toKeep: [] };
  }
  return {
    toKeep: entries.slice(0, keepLast),
    toDelete: entries.slice(keepLast),
  };
}
