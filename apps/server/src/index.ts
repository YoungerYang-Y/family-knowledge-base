import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';

export function createApp(): Hono {
  const app = new Hono();

  app.get('/health', (c) => {
    return c.json({ status: 'ok', service: 'fkb-server' });
  });

  return app;
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1]!)).href;

if (isMainModule) {
  const port = Number(process.env['FKB_PORT'] ?? 8787);
  const host = process.env['FKB_HOST'] ?? '127.0.0.1';
  const app = createApp();
  serve({ fetch: app.fetch, port, hostname: host }, () => {
    console.log(`fkb-server listening on http://${host}:${port}`);
  });
}
