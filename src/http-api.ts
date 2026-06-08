import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { Logger } from './logger.js';
import * as queue from './queue.js';

export interface HttpApiOptions {
  port: number;
  host: string;
  log: Logger;
}

export async function startHttpApi(opts: HttpApiOptions): Promise<{ close: () => Promise<void>; port: number }> {
  const { port, host, log } = opts;
  let actualPort = port;

  const server = createServer((req, res) => {
    void handle(req, res);
  });

  function json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const session = url.searchParams.get('session') || req.headers['x-opencode-session']?.toString() || 'unknown';
    const method = req.method || 'GET';

    if (method === 'GET' && url.pathname === '/health') {
      return json(res, 200, { ok: true, queue: queue.size() });
    }

    if (method === 'GET' && url.pathname === '/notifications') {
      const drainMode = url.searchParams.get('drain') !== 'false';
      const list = drainMode ? queue.drain(session) : queue.pending(session);
      log.debug({ session, count: list.length }, 'http GET /notifications');
      return json(res, 200, { session, count: list.length, notifications: list });
    }

    if (method === 'POST' && url.pathname === '/notifications/ack') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}') as { id?: string };
        if (!body.id) return json(res, 400, { ok: false, error: 'id required' });
        const ok = queue.ack(body.id, session);
        return json(res, ok ? 200 : 404, { ok, session, id: body.id });
      } catch (err) {
        const e = err as { message: string };
        return json(res, 400, { ok: false, error: e.message });
      }
    }

    if (method === 'DELETE' && url.pathname === '/notifications') {
      queue.clear();
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { ok: false, error: 'not found' });
  }

  return new Promise<{ close: () => Promise<void>; port: number }>((resolveP) => {
  server.listen(actualPort, host, () => {
    const addr = server.address();
    if (addr && typeof addr === 'object') actualPort = addr.port;
    log.info({ port: actualPort, host }, 'HTTP API listening');
    resolveP({
      port: actualPort,
      close: () => new Promise<void>((r) => server.close(() => r())),
    });
  });
  });
}
