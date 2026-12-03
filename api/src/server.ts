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
import './routes/membership.js';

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
      ...(req.ip ? { ip: req.ip } : {}),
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

/**
 * A comma-separated list of full origins (`https://www.example-club.org`)
 * from an environment variable; anything else in it is ignored.
 *
 * MEMBERSHIP_ALLOWED_ORIGINS: sites whose own copy of the membership form may
 * post to /api/membership/*. MEMBERSHIP_FRAME_ORIGINS: sites that may show
 * this app's /membership page in an iframe. Separate on purpose, so a site
 * that posts directly is not also allowed to frame. Both default to none.
 */
function originList(name: string): string[] {
  return (process.env[name] ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter((o) => /^https?:\/\/[^/\s]+$/.test(o));
}

const FOREIGN_KEY_MISSING = 'ER_NO_REFERENCED_ROW_2';
const FOREIGN_KEY_IN_USE = 'ER_ROW_IS_REFERENCED_2';

export function createApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', process.env.TRUST_PROXY === '1');

  const allowedOrigins = originList('MEMBERSHIP_ALLOWED_ORIGINS');
  const frameOrigins = originList('MEMBERSHIP_FRAME_ORIGINS');
  const ownOrigin = (() => {
    try { return new URL(process.env.PUBLIC_BASE_URL ?? '').origin; } catch { return null; }
  })();

  // The same headers the original Static Web Apps config set globally.
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    // Every page refuses to be framed, except the membership form when
    // MEMBERSHIP_FRAME_ORIGINS lists who may embed it. The session cookie is
    // SameSite, so a framed page is never signed in.
    if (req.path.startsWith('/membership') && frameOrigins.length > 0) {
      res.setHeader('Content-Security-Policy', `frame-ancestors 'self' ${frameOrigins.join(' ')}`);
    } else {
      res.setHeader('X-Frame-Options', 'DENY');
    }
    next();
  });

  // CORS for the public membership routes only, and only for listed origins.
  // No credentials are allowed: these routes take no cookie, so a page on
  // another site can submit a form but never act as anyone.
  app.use('/api/membership', (req, res, next) => {
    const origin = req.get('origin');
    if (origin && allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
    }
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') { res.status(204).end(); return; }

    if (req.method === 'POST') {
      // CORS only stops a browser *reading* the answer: a plain HTML form or a
      // text/plain fetch from any site is sent without asking first. So the
      // origin is checked here too. Browsers always send one on a POST; a
      // request with none is not from a web page, and the captcha and rate
      // limits deal with it.
      if (origin) {
        let host: string | null = null;
        try { host = new URL(origin).host; } catch { /* not a URL: refused below */ }
        const own = origin === ownOrigin || (host !== null && host === req.get('host'));
        if (!own && !allowedOrigins.includes(origin)) {
          res.status(403).json({ error: 'this site is not allowed to send membership forms' });
          return;
        }
      }
      // Only JSON. Anything else is what a cross-site form post would send.
      if (!req.is('application/json')) {
        res.status(415).json({ error: 'send the form as JSON' });
        return;
      }
    }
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
