import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

export const serviceNames = {
  'auth-user-service': 'Auth Service', 'drawing-processing-service': 'Drawing Service',
  'aquarium-ecosystem-service': 'Aquarium Service', 'gallery-collection-service': 'Gallery Service',
};
const labels = new Set([...Object.values(serviceNames), 'Pecera Web', 'Móvil QR', 'Lienzo Web', 'Supabase', 'Supabase Auth', 'Supabase Storage', 'Sightengine API', 'OpenWeather API', 'WS Pecera']);
const actions = new Set(['GET /api/v1/session', 'GET /api/v1/me', 'PATCH /api/v1/me', 'GET /api/v1/creators', 'GET /api/v1/creators/:id', 'GET /api/v1/capabilities', 'POST /api/v1/drawings', 'GET /api/v1/aquarium', 'GET /api/v1/weather', 'GET /api/creators/:id/fish', 'GET /api/v1/creators/:id/fish', 'GET /api/personal-aquarium', 'GET /api/v1/personal-aquarium', ...['GET', 'POST', 'DELETE'].flatMap((method) => [`${method} /api/personal-aquarium/:fishId`, `${method} /api/v1/personal-aquarium/:fishId`]), 'HTTP request', 'Verificar sesión', 'Consultar datos', 'Guardar datos', 'Eliminar datos', 'Almacenar sprite', 'Consultar almacenamiento', 'Revisar imagen', 'Moderar dibujo', 'Moderar nombre', 'Consultar clima', 'Pez añadido', 'Conectar pecera']);
const context = new AsyncLocalStorage();
const nativeFetch = globalThis.fetch;

// Only fixed vocabulary leaves the process: never a URL, query, body, user ID or error.
export function sanitizeEvent(input) {
  const code = Number.parseInt(input?.status, 10);
  return {
    id: randomUUID(), timestamp: new Date().toISOString(),
    source: labels.has(input?.source) ? input.source : 'Pecera Web',
    target: labels.has(input?.target) ? input.target : 'Aquarium Service',
    action: actions.has(input?.action) ? input.action : 'HTTP request',
    status: `${code >= 100 && code <= 599 ? code : 500} ${code === 403 ? 'BLOCKED' : code >= 400 || !(code >= 100) ? 'ERROR' : 'OK'}`,
    latencyMs: Math.round(Math.max(0, Math.min(300_000, Number(input?.latencyMs) || 0))),
  };
}

export function createTelemetry(service) {
  const target = serviceNames[service];
  const recent = [], listeners = new Set(), dependencies = new Map();
  let blocked = 0;
  const startedAt = new Date().toISOString();
  function emit(input) {
    try {
      const event = sanitizeEvent({ source: context.getStore()?.source || target, target, ...input });
      recent.push(event); if (recent.length > 50) recent.shift();
      if (event.status === '403 BLOCKED' && ['Moderar dibujo', 'Moderar nombre'].includes(event.action)) blocked++;
      if (['Supabase', 'Supabase Auth', 'Supabase Storage', 'Sightengine API', 'OpenWeather API'].includes(event.target) && event.action !== 'Moderar dibujo' && event.action !== 'Moderar nombre') dependencies.set(event.target, event);
      // Subscribers can never propagate failures into the original action.
      for (const listener of listeners) { try { listener(event); } catch { /* best effort */ } }
    } catch { /* Telemetry is optional even when its own implementation fails. */ }
  }
  return {
    emit, recent: () => recent.map((event) => ({ ...event })),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    snapshot: () => ({ service: target, startedAt, blocked, dependencies: [...dependencies.values()] }),
    middleware(req, res, next) {
      if (req.path === '/health' || req.path.includes('/monitor')) return next();
      const start = performance.now();
      const source = ['Móvil QR', 'Lienzo Web'].includes(req.get('X-Telemetry-Source')) ? req.get('X-Telemetry-Source') : 'Pecera Web';
      res.once('finish', () => {
        const paths = Array.isArray(req.route?.path) ? req.route.path : [req.route?.path];
        const route = paths.find((path) => typeof path === 'string' && (path.startsWith('/api/v1/') === req.path.startsWith('/api/v1/'))) || paths[0];
        emit({ source, action: `${req.method} ${route || ''}`, status: res.statusCode, latencyMs: performance.now() - start });
      });
      context.run({ source }, next);
    },
  };
}

export function observeFetch(telemetry, supabaseUrl, fetchImpl = nativeFetch) {
  let supabaseOrigin;
  try { supabaseOrigin = new URL(supabaseUrl).origin; } catch { /* Unconfigured service */ }
  return async (input, init) => {
    let target, action;
    try {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (url.origin === supabaseOrigin) {
        const method = init?.method || input?.method || 'GET';
        target = url.pathname.startsWith('/auth/') ? 'Supabase Auth' : url.pathname.startsWith('/storage/') ? 'Supabase Storage' : 'Supabase';
        action = target === 'Supabase Auth' ? 'Verificar sesión' : target === 'Supabase Storage' ? (method === 'GET' ? 'Consultar almacenamiento' : 'Almacenar sprite') : method === 'GET' ? 'Consultar datos' : method === 'DELETE' ? 'Eliminar datos' : 'Guardar datos';
      } else if (url.origin === 'https://api.sightengine.com') { target = 'Sightengine API'; action = 'Revisar imagen'; }
      else if (url.origin === 'https://api.openweathermap.org') { target = 'OpenWeather API'; action = 'Consultar clima'; }
    } catch { /* Preserve fetch behavior for unusual inputs. */ }
    const start = performance.now();
    try {
      const response = await fetchImpl(input, init);
      if (target) telemetry.emit({ target, action, status: response.status, latencyMs: performance.now() - start });
      return response;
    } catch (error) {
      if (target) telemetry.emit({ target, action, status: 503, latencyMs: performance.now() - start });
      throw error;
    }
  };
}

// A bounded outbox, on a separate timer: requests never await the collector.
export function forwardTelemetry(telemetry, { url, token, service }, fetchImpl = nativeFetch) {
  if (!url || !token) return () => {};
  const queue = [];
  let pending = false, stopped = false;
  const off = telemetry.subscribe((event) => { queue.push(event); if (queue.length > 50) queue.shift(); });
  const timer = setInterval(async () => {
    if (pending || stopped || !queue.length) return;
    pending = true;
    const batch = queue.splice(0, 25);
    try {
      const response = await fetchImpl(`${url.replace(/\/+$/, '')}/api/v1/monitor/ingest`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ service, events: batch, blocked: telemetry.snapshot().blocked, startedAt: telemetry.snapshot().startedAt }), signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error();
    } catch {
      const available = Math.max(0, 50 - queue.length);
      if (!stopped && available) queue.unshift(...batch.slice(-available));
    }
    finally { pending = false; }
  }, 1000);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); off(); queue.length = 0; };
}
