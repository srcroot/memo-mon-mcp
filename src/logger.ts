import pino from 'pino';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ROOT } from './config.js';

const isTty = process.stdout.isTTY;

export function createLogger(filePath?: string) {
  const streams: { stream: pino.StreamEntry['stream'] }[] = [
    {
      stream: pino.transport({
        target: 'pino-pretty',
        options: { colorize: isTty, translateTime: 'SYS:HH:MM:ss.l' },
      }) as never,
    },
  ];

  if (filePath) {
    const abs = resolve(ROOT, filePath);
    if (!existsSync(dirname(abs))) mkdirSync(dirname(abs), { recursive: true });
    streams.push({
      stream: pino.destination({ dest: abs, sync: true, mkdir: true }),
    });
  }

  return pino(
    { level: process.env.LOG_LEVEL || 'info' },
    pino.multistream(streams as never),
  );
}

export type Logger = ReturnType<typeof createLogger>;
