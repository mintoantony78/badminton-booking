import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { routes, type Handler, type HttpRequest } from './infra/http.js';
import { ConflictExhausted } from './infra/db.js';

// Each module registers its routes as it loads.
import './routes/register.js';
import './routes/auth.js';
import './routes/me.js';
import './routes/slots.js';
import './routes/bookings.js';
import './routes/admin-players.js';
import './routes/admin-taxonomy.js';
import './routes/admin-slots.js';
import './routes/admin-roster.js';
import './routes/history.js';
import './routes/billing.js';
import './routes/cron.js';
import './routes/settings.js';

/**
 * The built React app: WEB_DIR if set, else api/public, which `npm run build`
 * in web/ writes and which is committed so the api folder deploys on its own.
 * Null only if both are missing — the API still works without it.
 */
function webDir(): string | null {
  if (process.env.WEB_DIR) return process.env.WEB_DIR;
  const candidate = fileURLToPath(new URL('../public', import.meta.url));
  return existsSync(join(candidate, 'index.html')) ? candidate : null;
}

function adapt(handler: Handler) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const body: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const request: HttpRequest = {
      method: req.method,
      url: `${req.protocol}://${req.get('host') ?? 'localhost'}${req.originalUrl}`,
      headers: { get: (name) => req.get(name) ?? null },
      params: req.params as Record<string, string>,
      json: async () => JSON.parse(body.toString('utf8')) as unknown,
    };
    try {
      const out = await handler(request);
      res.status(out.status ?? 200);
      for (const [name, value] of Object.entries(out.headers ?? {})) res.setHeader(name, value);
      if (out.jsonBody === undefined) res.end();
      else res.json(out.jsonBody);
    } catch (error) {
      next(error);
    }
  };
}

const FOREIGN_KEY_MISSING = 'ER_NO_REFERENCED_ROW_2';
const FOREIGN_KEY_IN_USE = 'ER_ROW_IS_REFERENCED_2';

export function createApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', process.env.TRUST_PROXY === '1');

  // The same headers the original Static Web Apps config set globally.
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });

  const api = express.Router();
  // Raw bytes: each handler parses its own body, so a malformed one is that
  // handler's 400, not a framework error page.
  api.use(express.raw({ type: () => true, limit: '1mb' }));
  for (const r of routes) {
    const method = r.method.toLowerCase() as 'get' | 'post' | 'patch' | 'delete';
    api[method](`/${r.path}`, adapt(r.handler));
  }
  api.use((_req, res) => { res.status(404).json({ error: 'not found' }); });
  api.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const code = typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
    if (error instanceof ConflictExhausted) {
      res.status(409).json({ error: error.message });
    } else if (code === FOREIGN_KEY_MISSING) {
      res.status(400).json({ error: 'that refers to something that does not exist' });
    } else if (code === FOREIGN_KEY_IN_USE) {
      res.status(409).json({ error: 'that is still in use elsewhere' });
    } else {
      console.error(error);
      res.status(500).json({ error: 'something went wrong on the server' });
    }
  });
  app.use('/api', api);

  // The SPA uses pushState routing, so every other GET that is not a file
  // gets index.html — what the original navigationFallback did.
  const web = webDir();
  if (!web) {
    console.warn('api/public not found — serving the API only. Build the React app with `npm run build` in web/.');
  } else {
    // Vite fingerprints everything under assets/, so those may be cached for good.
    app.use('/assets', express.static(join(web, 'assets'), { immutable: true, maxAge: '1y' }));
    app.use(express.static(web, { index: 'index.html' }));
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      res.sendFile(join(web, 'index.html'));
    });
  }

  return app;
}
