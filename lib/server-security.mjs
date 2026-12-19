import crypto from 'node:crypto';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export const BASE_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none';",
};

export const ARTIFACT_FRAME_CSP =
  "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' data: blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self';";

export function generateSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

export function buildAllowedHosts({ host = '127.0.0.1', port = 8084 } = {}) {
  const numericPort = Number(port);
  const hosts = new Set([
    `127.0.0.1:${numericPort}`,
    `localhost:${numericPort}`,
    `[::1]:${numericPort}`,
  ]);

  const cleanHost = String(host || '').trim().toLowerCase();
  if (cleanHost && cleanHost !== '0.0.0.0' && cleanHost !== '::') {
    const formatted = cleanHost.includes(':') && !cleanHost.startsWith('[') ? `[${cleanHost}]` : cleanHost;
    hosts.add(`${formatted}:${numericPort}`);
  }

  if (numericPort === 80) {
    hosts.add('127.0.0.1');
    hosts.add('localhost');
    hosts.add('[::1]');
    if (cleanHost && cleanHost !== '0.0.0.0' && cleanHost !== '::') {
      hosts.add(cleanHost);
    }
  }

  return hosts;
}

export function buildAllowedOrigins({ host = '127.0.0.1', port = 8084 } = {}) {
  const numericPort = Number(port);
  const suffix = numericPort === 80 ? '' : `:${numericPort}`;
  const origins = new Set([
    `http://127.0.0.1${suffix}`,
    `http://localhost${suffix}`,
    `http://[::1]${suffix}`,
  ]);

  const cleanHost = String(host || '').trim().toLowerCase();
  if (cleanHost && cleanHost !== '0.0.0.0' && cleanHost !== '::') {
    const formatted = cleanHost.includes(':') && !cleanHost.startsWith('[') ? `[${cleanHost}]` : cleanHost;
    origins.add(`http://${formatted}${suffix}`);
  }

  return origins;
}

export function isValidSessionToken(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) {
    return false;
  }
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function isJsonContentType(contentTypeHeader) {
  if (typeof contentTypeHeader !== 'string') return false;
  const mediaType = contentTypeHeader.split(';')[0].trim().toLowerCase();
  return mediaType === 'application/json';
}

export function injectSessionTokenHtml(html, token) {
  const safeToken = String(token || '').replace(/[^a-f0-9]/gi, '');
  const metaTag = `  <meta name="loom-session-token" content="${safeToken}" />\n`;
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `${metaTag}</head>`);
  }
  return `${metaTag}${html}`;
}

export function validateRequestSecurity({
  method,
  pathname,
  headers,
  host = '127.0.0.1',
  port = 8084,
  sessionToken,
}) {
  const normalizedMethod = String(method || 'GET').toUpperCase();
  const hostHeader = String(headers?.host || '').trim().toLowerCase();
  const allowedHosts = buildAllowedHosts({ host, port });

  if (!hostHeader || !allowedHosts.has(hostHeader)) {
    return {
      ok: false,
      status: 403,
      error: 'Forbidden: invalid Host header.',
    };
  }

  const originHeader = headers?.origin;
  if (originHeader !== undefined) {
    const normalizedOrigin = String(originHeader).trim().toLowerCase();
    const allowedOrigins = buildAllowedOrigins({ host, port });
    if (!normalizedOrigin || !allowedOrigins.has(normalizedOrigin)) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: cross-origin request rejected.',
      };
    }
  }

  if (normalizedMethod === 'OPTIONS') {
    return {
      ok: false,
      status: 403,
      error: 'Forbidden: cross-origin preflight not permitted.',
    };
  }

  const isApiRoute = pathname === '/api' || pathname.startsWith('/api/');
  if (isApiRoute) {
    if (pathname === '/api/health' && normalizedMethod === 'GET') {
      return { ok: true };
    }

    const providedToken = headers?.['x-loom-token'];
    if (!isValidSessionToken(providedToken, sessionToken)) {
      return {
        ok: false,
        status: 401,
        error: 'Unauthorized: missing or invalid session token.',
      };
    }

    if (MUTATING_METHODS.has(normalizedMethod) && !isJsonContentType(headers?.['content-type'])) {
      return {
        ok: false,
        status: 415,
        error: 'Unsupported Media Type: Content-Type must be application/json.',
      };
    }
  }

  return { ok: true };
}
