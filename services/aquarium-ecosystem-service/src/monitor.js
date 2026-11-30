import { timingSafeEqual } from 'node:crypto';
import { rateLimit } from '@fish-tank/service-core';
import { sanitizeEvent, serviceNames } from '../../_shared/src/telemetry.js';

export function createMonitorHub(telemetry) {
  const events = [], seen = new Set(), listeners = new Set();
  const blocked = new Map();
  function accept(input) {
    const event = sanitizeEvent(input);
    if (typeof input?.timestamp === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(input.timestamp) && Number.isFinite(Date.parse(input.timestamp))) event.timestamp = input.timestamp;
    events.push(event); if (events.length > 50) events.shift();
    for (const listener of listeners) { try { listener(event); } catch { /* independent observers */ } }
  }
  const off = telemetry.subscribe(accept);
  return {
    events: () => events.map((event) => ({ ...event })),
    blocked: () => blocked.get('drawing-processing-service') || null,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    ingest(payload) {
      if (!Object.hasOwn(serviceNames, payload?.service) || !Array.isArray(payload.events) || payload.events.length > 25) return false;
      for (const input of payload.events) {
        if (!/^[0-9a-f-]{36}$/i.test(input?.id || '') || seen.has(input.id)) continue;
        seen.add(input.id); if (seen.size > 500) seen.delete(seen.values().next().value);
        accept(input);
      }
      if (Number.isSafeInteger(payload.blocked) && payload.blocked >= 0 && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(payload.startedAt || '')) {
        const previous = blocked.get(payload.service);
        if (!previous || previous.since < payload.startedAt || (previous.since === payload.startedAt && previous.total <= payload.blocked)) blocked.set(payload.service, { total: payload.blocked, since: payload.startedAt });
      }
      return true;
    },
    close() { off(); listeners.clear(); },
  };
}

export function registerMonitorIngest(app, hub, serviceToken) {
  const ingestLimit = rateLimit({ windowMs: 60_000, limit: 240, standardHeaders: 'draft-8', legacyHeaders: false });
  app.post('/api/v1/monitor/ingest', ingestLimit, (req, res) => {
    const candidate = req.get('authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1] || '';
    const a = Buffer.from(candidate), b = Buffer.from(serviceToken || '');
    if (req.headers.origin || !b.length || a.length !== b.length || !timingSafeEqual(a, b)) return res.status(403).end();
    res.status(hub.ingest(req.body) ? 202 : 400).end();
  });
}

export function attachMonitor(io, hub, access, { refreshMs = 15_000 } = {}) {
  const namespace = io.of('/monitor'), room = 'soa-monitor-room';
  namespace.use(async (socket, next) => {
    if (!await access.authorize(socket.handshake.auth?.token)) {
      const error = new Error('Solo administradores.'); error.data = { code: 'ADMIN_REQUIRED' }; return next(error);
    }
    next();
  });
  const off = hub.subscribe((event) => namespace.to(room).emit('monitor:event', event));
  namespace.on('connection', (socket) => {
    let busy = false;
    const token = socket.handshake.auth.token;
    // Expiry is an additional cutoff; signature validation is done by Supabase above.
    let expiryTimer;
    try {
      const exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).exp;
      if (Number.isFinite(exp)) expiryTimer = setTimeout(() => socket.disconnect(true), Math.min(2_147_483_647, Math.max(0, exp * 1000 - Date.now())));
    } catch { /* Authorizer is authoritative (also injectable in tests). */ }
    socket.join(room);
    socket.emit('monitor:history', hub.events());
    async function refresh() {
      if (busy || !socket.connected) return;
      busy = true;
      try {
        // Recheck role/session throughout the connection, not just at handshake.
        socket.leave(room);
        if (!await access.authorize(token)) { socket.emit('monitor:denied'); socket.disconnect(true); return; }
        if (!socket.connected) return;
        socket.join(room);
        socket.emit('monitor:history', hub.events());
        try {
          const counts = await access.counts(token);
          if (socket.connected) socket.emit('monitor:counts', { ...counts, blocked: hub.blocked(), updatedAt: new Date().toISOString(), available: true });
        } catch { socket.emit('monitor:counts', { available: false, blocked: hub.blocked() }); }
      } finally { busy = false; }
    }
    void refresh();
    const timer = setInterval(refresh, refreshMs); timer.unref();
    socket.on('disconnect', () => { clearInterval(timer); clearTimeout(expiryTimer); });
  });
  return () => { off(); hub.close(); namespace.disconnectSockets(true); };
}
