import chalk from 'chalk';
import cron from 'node-cron';
import { collectMemory, type MemorySnapshot } from './collectors/memory.js';
import { collectDisk, listBackups, type DiskSnapshot } from './collectors/disk.js';
import {
  dropPageCaches,
  killTopMemoryHogs,
  journalVacuum,
  cleanTmp,
  removeOldBackups,
  type ActionResult,
} from './actions/cleanup.js';
import {
  dockerPruneImages,
  dockerPruneStopped,
  dockerPruneBuildCache,
  dockerPruneVolumes,
  dockerSnapshot,
} from './actions/docker.js';
import { notify, shouldCooldown } from './notify.js';
import { readState, writeState, recordCleanup, type MonitorState } from './state.js';
import { enqueue } from './queue.js';
import type { MonitorConfig } from './config.js';
import type { Logger } from './logger.js';

export type Severity = 'ok' | 'warn' | 'critical';

export interface CheckOutcome {
  resource: 'memory' | 'swap' | 'disk' | 'load';
  severity: Severity;
  message: string;
  actions: ActionResult[];
}

export class Monitor {
  private running = false;
  private state: MonitorState;
  constructor(
    private config: MonitorConfig,
    private log: Logger,
  ) {
    this.state = readState();
  }

  async tick(): Promise<CheckOutcome[]> {
    this.state = readState();
    const [mem, disk] = await Promise.all([collectMemory(this.config.memory.actions.protectedCommands), collectDisk(this.config.disk.paths, this.config.disk.ignoreMounts)]);
    const outcomes: CheckOutcome[] = [];
    outcomes.push(...(await this.checkMemory(mem)));
    outcomes.push(...(await this.checkDisk(disk)));
    outcomes.push(...this.checkLoad(mem));
    writeState(this.state);
    return outcomes;
  }

  private async checkMemory(mem: MemorySnapshot): Promise<CheckOutcome[]> {
    const outcomes: CheckOutcome[] = [];
    const { warnPct, criticalPct, actions } = this.config.memory;

    let severity: Severity = 'ok';
    if (mem.usedPct >= criticalPct) severity = 'critical';
    else if (mem.usedPct >= warnPct) severity = 'warn';

    if (severity === 'ok') return outcomes;

    const actionsTaken: ActionResult[] = [];
    const key = `memory:${severity}`;
    if (shouldCooldown(key, this.config.notify.cooldownSeconds)) {
      this.log.debug({ key }, 'notify cooldown active');
      outcomes.push({ resource: 'memory', severity, message: `mem ${mem.usedPct.toFixed(1)}% (cooldown)`, actions: [] });
      return outcomes;
    }

    this.log.warn({ usedPct: mem.usedPct.toFixed(1) }, `MEMORY ${severity.toUpperCase()}`);

    if (actions.dropCaches) actionsTaken.push(await dropPageCaches(this.log));
    if (actions.killTopHogs && severity === 'critical') {
      actionsTaken.push(await killTopMemoryHogs(this.log, actions.hogMemoryThresholdMB, actions.hogMaxKill, mem.topProcesses));
    }

    notify(this.log, {
      level: severity,
      title: `Memory ${severity} (${mem.usedPct.toFixed(0)}%)`,
      body: `used ${(mem.usedBytes / 1024 ** 3).toFixed(1)} GiB / ${(mem.totalBytes / 1024 ** 3).toFixed(1)} GiB\nActions: ${actionsTaken.map((a) => a.action).join(', ') || 'none'}`,
      channels: this.config.notify,
    });

    const suggestions: string[] = [];
    if (mem.usedPct >= 80) {
      suggestions.push('Run /compact in this opencode session to free context window');
    }
    enqueue({
      level: severity,
      resource: 'memory',
      title: `Memory ${severity} (${mem.usedPct.toFixed(0)}%)`,
      body: `used ${(mem.usedBytes / 1024 ** 3).toFixed(1)} GiB / ${(mem.totalBytes / 1024 ** 3).toFixed(1)} GiB`,
      actions: actionsTaken.map((a) => a.action),
      suggestions,
    });

    this.state = recordCleanup(this.state, `memory-${severity}`, actionsTaken.map((a) => `${a.action}:${a.ok ? 'ok' : 'fail'}`).join('; '));
    outcomes.push({ resource: 'memory', severity, message: `mem ${mem.usedPct.toFixed(1)}%`, actions: actionsTaken });
    return outcomes;
  }

  private async checkDisk(disk: DiskSnapshot): Promise<CheckOutcome[]> {
    const outcomes: CheckOutcome[] = [];
    const { warnPct, criticalPct, paths, actions } = this.config.disk;

    const offenders = disk.mounts.filter((m) => paths.length === 0 || paths.some((p) => m.mount === p || m.mount.startsWith(p)));
    const worst = offenders.reduce<typeof offenders[number] | null>((acc, m) => (acc === null || m.usedPct > acc.usedPct ? m : acc), null);

    if (!worst) return outcomes;

    let severity: Severity = 'ok';
    if (worst.usedPct >= criticalPct) severity = 'critical';
    else if (worst.usedPct >= warnPct) severity = 'warn';

    if (severity === 'ok') return outcomes;

    const key = `disk:${severity}:${worst.mount}`;
    if (shouldCooldown(key, this.config.notify.cooldownSeconds)) {
      outcomes.push({ resource: 'disk', severity, message: `disk ${worst.mount} ${worst.usedPct.toFixed(1)}% (cooldown)`, actions: [] });
      return outcomes;
    }

    this.log.warn({ mount: worst.mount, usedPct: worst.usedPct.toFixed(1) }, `DISK ${severity.toUpperCase()}`);

    const actionsTaken: ActionResult[] = [];
    if (actions.pruneStoppedContainers) actionsTaken.push(await dockerPruneStopped(this.log));
    if (actions.pruneBuildCache && severity === 'critical') actionsTaken.push(await dockerPruneBuildCache(this.log));
    if (actions.dockerPrune) actionsTaken.push(await dockerPruneImages(this.log));
    if (actions.pruneVolumes) actionsTaken.push(await dockerPruneVolumes(this.log));
    if (actions.cleanJournalDays > 0) actionsTaken.push(await journalVacuum(actions.cleanJournalDays, this.log));
    if (actions.cleanTmpDays > 0) actionsTaken.push(await cleanTmp(actions.cleanTmpDays, this.log));
    if (actions.backupGlob) {
      const { toDelete } = listBackups(actions.backupGlob, actions.removeOldBackupsKeep);
      actionsTaken.push(await removeOldBackups(toDelete, this.log));
    }

    notify(this.log, {
      level: severity,
      title: `Disk ${severity} on ${worst.mount} (${worst.usedPct.toFixed(0)}%)`,
      body: `used ${(worst.usedBytes / 1024 ** 3).toFixed(1)} GiB / ${(worst.sizeBytes / 1024 ** 3).toFixed(1)} GiB\nActions: ${actionsTaken.map((a) => a.action).join(', ') || 'none'}`,
      channels: this.config.notify,
    });

    enqueue({
      level: severity,
      resource: 'disk',
      title: `Disk ${severity} on ${worst.mount} (${worst.usedPct.toFixed(0)}%)`,
      body: `used ${(worst.usedBytes / 1024 ** 3).toFixed(1)} GiB / ${(worst.sizeBytes / 1024 ** 3).toFixed(1)} GiB`,
      actions: actionsTaken.map((a) => a.action),
      suggestions: [],
    });

    this.state = recordCleanup(this.state, `disk-${severity}-${worst.mount}`, actionsTaken.map((a) => `${a.action}:${a.ok ? 'ok' : 'fail'}`).join('; '));
    outcomes.push({ resource: 'disk', severity, message: `disk ${worst.mount} ${worst.usedPct.toFixed(1)}%`, actions: actionsTaken });
    return outcomes;
  }

  private checkLoad(mem: MemorySnapshot): CheckOutcome[] {
    const { warnPerCpu, criticalPerCpu } = this.config.loadAverage;
    const l1 = mem.loadAverage[0];
    const perCpu = l1 / mem.cpuCount;
    let severity: Severity = 'ok';
    if (perCpu >= criticalPerCpu) severity = 'critical';
    else if (perCpu >= warnPerCpu) severity = 'warn';
    if (severity === 'ok') return [];
    return [{ resource: 'load', severity, message: `load ${l1.toFixed(2)} (${perCpu.toFixed(2)}/cpu)`, actions: [] }];
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.log.info({ interval: this.config.interval }, 'monitor started');
    cron.schedule(this.config.interval, () => {
      this.tick().catch((err: Error) => this.log.error({ err: err.message }, 'tick failed'));
    });
  }

  stop(): void {
    this.running = false;
    cron.getTasks().forEach((t) => t.stop());
    this.log.info('monitor stopped');
  }

  async statusReport(): Promise<string> {
    const [mem, disk] = await Promise.all([collectMemory(this.config.memory.actions.protectedCommands), collectDisk(this.config.disk.paths, this.config.disk.ignoreMounts)]);
    const lines: string[] = [];
    lines.push(chalk.bold('\n=== Memory ==='));
    lines.push(`  total:    ${(mem.totalBytes / 1024 ** 3).toFixed(1)} GiB`);
    lines.push(`  used:     ${(mem.usedBytes / 1024 ** 3).toFixed(1)} GiB  ${chalk.yellow(`${mem.usedPct.toFixed(1)}%`)}`);
    lines.push(`  available:${(mem.availableBytes / 1024 ** 3).toFixed(1)} GiB`);
    lines.push(`  swap:     ${(mem.swapUsedBytes / 1024 ** 3).toFixed(1)} / ${(mem.swapTotalBytes / 1024 ** 3).toFixed(1)} GiB  ${chalk.yellow(`${mem.swapUsedPct.toFixed(1)}%`)}`);
    lines.push(`  cached:   ${(mem.cachedBytes / 1024 ** 3).toFixed(1)} GiB`);
    lines.push(`  load:     ${mem.loadAverage.map((l) => l.toFixed(2)).join(' / ')}  (${mem.cpuCount} CPU)`);
    lines.push(chalk.gray(`  top hogs:`));
    for (const p of mem.topProcesses.slice(0, 5)) {
      lines.push(chalk.gray(`    ${String(p.pid).padStart(6)} ${p.name.padEnd(20)} ${String(p.memRssMB).padStart(6)} MiB  ${p.cmd}`));
    }

    lines.push(chalk.bold('\n=== Disk ==='));
    for (const m of disk.mounts) {
      const usedGiB = (m.usedBytes / 1024 ** 3).toFixed(1);
      const sizeGiB = (m.sizeBytes / 1024 ** 3).toFixed(1);
      const color = m.usedPct >= this.config.disk.criticalPct ? chalk.red : m.usedPct >= this.config.disk.warnPct ? chalk.yellow : chalk.green;
      lines.push(`  ${m.mount.padEnd(28)} ${usedGiB} / ${sizeGiB} GiB  ${color(`${m.usedPct.toFixed(1)}%`)}`);
    }
    if (disk.docker) {
      const d = disk.docker;
      lines.push(chalk.bold('\n=== Docker ==='));
      lines.push(`  images:    ${d.imagesCount}  ${(d.imagesSize / 1024 ** 3).toFixed(1)} GiB  (reclaimable: ${(d.imagesReclaimable / 1024 ** 3).toFixed(1)} GiB)`);
      lines.push(`  containers:${d.containersCount}  (reclaimable: ${(d.containersReclaimable / 1024 ** 3).toFixed(1)} GiB)`);
      lines.push(`  volumes:   ${d.volumesCount}`);
      lines.push(`  build cache: ${(d.buildCacheSize / 1024 ** 3).toFixed(1)} GiB  (reclaimable: ${(d.buildCacheReclaimable / 1024 ** 3).toFixed(1)} GiB)`);
      lines.push(`  total reclaimable: ${chalk.yellow(`${(d.totalReclaimable / 1024 ** 3).toFixed(1)} GiB`)}`);
    }

    const s = readState();
    if (s.lastCleanups.length > 0) {
      lines.push(chalk.bold('\n=== Recent cleanups ==='));
      for (const c of s.lastCleanups.slice(0, 8)) {
        lines.push(chalk.gray(`  ${c.at}  ${c.kind}  ${c.result}`));
      }
    }
    return lines.join('\n');
  }
}
