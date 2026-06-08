import si from 'systeminformation';

export interface MemorySnapshot {
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  availableBytes: number;
  usedPct: number;
  swapTotalBytes: number;
  swapUsedBytes: number;
  swapUsedPct: number;
  cachedBytes: number;
  buffersBytes: number;
  topProcesses: Array<{ pid: number; name: string; memRssMB: number; cmd: string }>;
  loadAverage: [number, number, number];
  cpuCount: number;
}

interface SiProcess {
  pid: number;
  name: string;
  memRss?: number;
  command?: string;
}

const HOST_PROTECTED_DEFAULT = new Set([
  'systemd', 'sshd', 'memo-mon-mcp', 'node', 'npm', 'pnpm',
  'docker', 'containerd', 'chronyd', 'NetworkManager', 'dbus-daemon',
]);

export async function collectMemory(protectedNames: string[] = []): Promise<MemorySnapshot> {
  const [mem, load, procsList, cpu] = await Promise.all([
    si.mem(),
    si.currentLoad(),
    si.processes() as unknown as Promise<{ list: SiProcess[] }>,
    si.cpu(),
  ]);

  const protectedSet = new Set([
    ...HOST_PROTECTED_DEFAULT,
    ...protectedNames.map((c) => c.toLowerCase()),
  ]);

  const topProcesses: SiProcess[] = (procsList?.list || [])
    .filter((p: SiProcess) => (p.memRss || 0) > 0)
    .filter((p: SiProcess) => !protectedSet.has((p.name || '').toLowerCase()))
    .filter((p: SiProcess) => p.name !== 'node' || !(p.command || '').includes('memo-mon-mcp'))
    .sort((a: SiProcess, b: SiProcess) => (b.memRss || 0) - (a.memRss || 0))
    .slice(0, 10);

  const cpuCount = Array.isArray(cpu) ? cpu.length : ((cpu as { cores?: number }).cores || 1);

  return {
    totalBytes: mem.total,
    usedBytes: mem.used,
    freeBytes: mem.free,
    availableBytes: mem.available,
    usedPct: (mem.used / mem.total) * 100,
    swapTotalBytes: mem.swaptotal,
    swapUsedBytes: mem.swapused,
    swapUsedPct: mem.swaptotal > 0 ? (mem.swapused / mem.swaptotal) * 100 : 0,
    cachedBytes: mem.cached || 0,
    buffersBytes: mem.buffers || 0,
    topProcesses: topProcesses.map((p) => ({
      pid: p.pid,
      name: p.name,
      memRssMB: Math.round((p.memRss || 0) / 1024 / 1024),
      cmd: (p.command || '').slice(0, 120),
    })),
    loadAverage: [load.avgLoad, load.avgLoad, load.avgLoad],
    cpuCount,
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}
