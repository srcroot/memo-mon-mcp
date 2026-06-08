#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync, openSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import chalk from 'chalk';
import { loadConfig, ROOT, ensureDir } from './config.js';
import { createLogger } from './logger.js';
import { Monitor } from './monitor.js';
import { dropPageCaches, killTopMemoryHogs, journalVacuum, cleanTmp } from './actions/cleanup.js';
import { dockerPruneImages, dockerPruneStopped, dockerPruneBuildCache, dockerPruneVolumes } from './actions/docker.js';
import { collectMemory } from './collectors/memory.js';
import { collectDisk, listBackups } from './collectors/disk.js';
import { removeOldBackups } from './actions/cleanup.js';
import { startHttpApi } from './http-api.js';
import { startMcpServer } from './mcp-server.js';
import { randomUUID } from 'node:crypto';

const program = new Command();
const log = createLogger();

program
  .name('memo-mon-mcp')
  .description('Memory & storage watchdog MCP server — auto-takes action when full')
  .version('1.0.0');

program
  .command('start')
  .description('Start the monitor in the foreground (cron-driven; respects config interval)')
  .option('--daemon', 'detach into background (writes pid file)')
  .option('--no-api', 'skip HTTP API server')
  .option('--no-mcp', 'skip MCP stdio server (only relevant if piped to MCP transport)')
  .action(async (opts) => {
    if (opts.daemon) return daemonize();
    const cfg = loadConfig();
    const m = new Monitor(cfg, log);
    m.start();

    if (cfg.api.enabled && opts.api) {
      startHttpApi({ port: cfg.api.port, host: cfg.api.host, log });
    }

    const shutdown = () => { m.stop(); process.exit(0); };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    setInterval(() => {}, 1 << 30);
  });

program
  .command('api')
  .description('Start only the HTTP API server (port 9876 by default) — no cron checks')
  .action(async () => {
    const cfg = loadConfig();
    const api = await startHttpApi({ port: cfg.api.port, host: cfg.api.host, log });
    console.log(chalk.green(`HTTP API listening on http://${cfg.api.host}:${api.port}`));
    console.log(chalk.gray(`  GET  /health`));
    console.log(chalk.gray(`  GET  /notifications?session=<id>&drain=true`));
    console.log(chalk.gray(`  POST /notifications/ack  body: {"id":"..."}`));
    console.log(chalk.gray(`  DELETE /notifications  (clear queue)`));
    process.on('SIGINT', () => api.close().then(() => process.exit(0)));
  });

program
  .command('mcp')
  .description('Run as an MCP stdio server (consumed by opencode or any MCP client)')
  .option('--session <id>', 'session id (default: random per connection)')
  .option('--no-drain', 'peek without marking as delivered')
  .action(async (opts) => {
    const cfg = loadConfig();
    const sessionId = opts.session || (cfg.mcp.sessionId === 'auto' ? `mcp-${randomUUID()}` : cfg.mcp.sessionId);
    const drain = opts.drain !== false;
    log.info({ sessionId, drain }, 'MCP stdio server starting');
    await startMcpServer({ sessionId, drain });
  });

program
  .command('queue')
  .description('Inspect the notification queue (all pending notifications)')
  .option('--drain <session>', 'drain notifications for the given session id')
  .option('--clear', 'clear the queue')
  .action(async (opts) => {
    const queue = await import('./queue.js');
    if (opts.clear) {
      queue.clear();
      console.log(chalk.green('queue cleared'));
      return;
    }
    if (opts.drain) {
      const list = queue.drain(opts.drain);
      console.log(JSON.stringify(list, null, 2));
      return;
    }
    const list = queue.pending();
    console.log(`${list.length} pending:`);
    console.log(JSON.stringify(list, null, 2));
  });

program
  .command('stop')
  .description('Stop a daemonized monitor')
  .action(() => {
    const cfg = loadConfig();
    const pidFile = resolve(ROOT, cfg.daemon.pidFile);
    if (!existsSync(pidFile)) {
      console.log(chalk.yellow('not running'));
      return;
    }
    const pid = parseInt(readFileSync(pidFile, 'utf-8').trim(), 10);
    try {
      process.kill(pid, 'SIGTERM');
      unlinkSync(pidFile);
      console.log(chalk.green(`stopped pid ${pid}`));
    } catch (err) {
      const e = err as { message: string };
      console.error(chalk.red(`failed: ${e.message}`));
      unlinkSync(pidFile);
    }
  });

program
  .command('status')
  .description('Print a one-shot snapshot of memory, disk, docker, and recent cleanups')
  .action(async () => {
    const cfg = loadConfig();
    const m = new Monitor(cfg, log);
    console.log(await m.statusReport());
  });

program
  .command('tick')
  .description('Run a single check + action cycle (no scheduling) and exit')
  .action(async () => {
    const cfg = loadConfig();
    const m = new Monitor(cfg, log);
    const outcomes = await m.tick();
    if (outcomes.length === 0) {
      console.log(chalk.green('all resources OK'));
    } else {
      for (const o of outcomes) {
        const color = o.severity === 'critical' ? chalk.red : o.severity === 'warn' ? chalk.yellow : chalk.green;
        console.log(color(`[${o.severity}] ${o.resource}: ${o.message}`));
        for (const a of o.actions) {
          const sign = a.ok ? chalk.green('✓') : chalk.red('✗');
          console.log(`  ${sign} ${a.action}: ${a.message}`);
        }
      }
    }
  });

program
  .command('cleanup')
  .description('Run all cleanup actions immediately (use when you know it is full)')
  .option('--memory', 'drop page caches and kill top hogs')
  .option('--docker', 'prune images, build cache, stopped containers')
  .option('--logs', 'vacuum journal and clean /tmp')
  .option('--backups', 'remove old backups per config retention')
  .option('--all', 'do everything')
  .action(async (opts) => {
    const cfg = loadConfig();
    const doAll = opts.all || (!opts.memory && !opts.docker && !opts.logs && !opts.backups);
    if (opts.memory || doAll) {
      console.log(chalk.cyan('→ drop page cache'));
      console.log('  ', await dropPageCaches(log));
      const mem = await collectMemory(cfg.memory.actions.protectedCommands);
      console.log(chalk.cyan('→ kill top memory hogs'));
      console.log('  ', await killTopMemoryHogs(log, cfg.memory.actions.hogMemoryThresholdMB, cfg.memory.actions.hogMaxKill, mem.topProcesses));
    }
    if (opts.docker || doAll) {
      console.log(chalk.cyan('→ docker prune stopped'));
      console.log('  ', await dockerPruneStopped(log));
      console.log(chalk.cyan('→ docker prune images'));
      console.log('  ', await dockerPruneImages(log));
      console.log(chalk.cyan('→ docker prune build cache'));
      console.log('  ', await dockerPruneBuildCache(log));
      if (cfg.disk.actions.pruneVolumes) {
        console.log(chalk.cyan('→ docker prune volumes'));
        console.log('  ', await dockerPruneVolumes(log));
      }
    }
    if (opts.logs || doAll) {
      console.log(chalk.cyan('→ journal vacuum'));
      console.log('  ', await journalVacuum(cfg.disk.actions.cleanJournalDays, log));
      console.log(chalk.cyan('→ clean /tmp'));
      console.log('  ', await cleanTmp(cfg.disk.actions.cleanTmpDays, log));
    }
    if (opts.backups || doAll) {
      const { toDelete } = listBackups(cfg.disk.actions.backupGlob, cfg.disk.actions.removeOldBackupsKeep);
      console.log(chalk.cyan(`→ remove old backups (keep ${cfg.disk.actions.removeOldBackupsKeep})`));
      console.log('  ', await removeOldBackups(toDelete, log));
    }
    console.log(chalk.green('done'));
  });

program
  .command('config')
  .description('Print the active configuration')
  .action(() => {
    const cfg = loadConfig();
    console.log(JSON.stringify(cfg, null, 2));
  });

function daemonize(): void {
  const cfg = loadConfig();
  const pidFile = resolve(ROOT, cfg.daemon.pidFile);
  const logFile = resolve(ROOT, cfg.daemon.logFile);
  ensureDir(pidFile);
  ensureDir(logFile);

  if (existsSync(pidFile)) {
    const pid = parseInt(readFileSync(pidFile, 'utf-8').trim(), 10);
    try {
      process.kill(pid, 0);
      console.error(chalk.red(`already running (pid ${pid})`));
      process.exit(1);
    } catch {
      unlinkSync(pidFile);
    }
  }

  const out = openSync(logFile, 'a');
  const err = openSync(logFile, 'a');
  const child = spawn(process.execPath, [process.argv[1], 'start'], {
    detached: true,
    stdio: ['ignore', out, err],
    env: process.env,
  });
  child.unref();
  writeFileSync(pidFile, String(child.pid));
  console.log(chalk.green(`started daemon pid ${child.pid}`));
  console.log(chalk.gray(`  log:  ${logFile}`));
  console.log(chalk.gray(`  pid:  ${pidFile}`));
}

program.parseAsync(process.argv).catch((err: Error) => {
  console.error(chalk.red(err.message));
  process.exit(1);
});
