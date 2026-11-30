import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { io } from 'socket.io-client';
import { PGlite } from '@electric-sql/pglite';
import { createTelemetry, sanitizeEvent, observeFetch, forwardTelemetry } from '../services/_shared/src/telemetry.js';
import { createMonitorAccess } from '../services/_shared/src/monitor-auth.js';
import { createBaseApp, finishApp } from '../services/_shared/src/index.js';
import { createMonitorHub, attachMonitor } from '../services/aquarium-ecosystem-service/src/monitor.js';
import { createAquariumServer } from '../services/aquarium-ecosystem-service/src/app.js';
import { createDrawingApp } from '../services/drawing-processing-service/src/app.js';
const { Server } = createRequire(new URL('../services/aquarium-ecosystem-service/package.json', import.meta.url))('socket.io');
const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const sharp = createRequire(new URL('../services/drawing-processing-service/package.json', import.meta.url))('sharp');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function once(socket, event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout ${event}`)), 2500);
    socket.once(event, (value) => { clearTimeout(timer); resolve(value); });
  });
}

test('telemetría: vocabulario cerrado, sin datos privados; retención de 50 y aislamiento de fallos', () => {
  const event = sanitizeEvent({ id, timestamp: 'email@example.com', source: 'Bearer secret', target: 'https://api?key=secret', action: `/fish/${id}`, status: '503 raw stack', latencyMs: -4, email: 'email@example.com', token: 'secret' });
  assert.doesNotMatch(JSON.stringify(event), /secret|example|11111111|stack|https/);
  assert.equal(event.status, '503 ERROR'); assert.equal(event.latencyMs, 0);
  assert.deepEqual(Object.keys(event), ['id', 'timestamp', 'source', 'target', 'action', 'status', 'latencyMs']);
  const telemetry = createTelemetry('drawing-processing-service');
  telemetry.subscribe(() => { throw new Error('observer failure'); });
  for (let n = 0; n < 70; n++) telemetry.emit({ action: 'Moderar dibujo', status: 403 });
  assert.equal(telemetry.recent().length, 50); assert.equal(telemetry.snapshot().blocked, 70);
});

test('el observador conserva Response y errores originales y nunca registra las credenciales de la URL', async () => {
  const telemetry = createTelemetry('aquarium-ecosystem-service');
  const response = new Response('{}', { status: 200 });
  const fetch = observeFetch(telemetry, 'https://example.supabase.co', async () => response);
  assert.equal(await fetch('https://api.openweathermap.org/data/2.5/weather?appid=secret'), response);
  assert.equal(telemetry.recent()[0].target, 'OpenWeather API');
  assert.doesNotMatch(JSON.stringify(telemetry.recent()), /appid|secret/);
  const error = new Error('private details');
  await assert.rejects(observeFetch(telemetry, '', async () => { throw error; })('https://api.sightengine.com/1.0/check.json'), (failure) => failure === error);
  assert.equal(telemetry.recent().at(-1).status, '503 ERROR');
});

test('peticiones siguen funcionando con colector caído; rutas con parámetros se sanitizan', async (t) => {
  const telemetry = createTelemetry('auth-user-service');
  let calls = 0;
  const close = forwardTelemetry(telemetry, { service: 'auth-user-service', url: 'https://collector.invalid', token: 'secret' }, async () => { calls++; throw new Error(); });
  t.after(close);
  const app = createBaseApp({ name: 'auth-user-service', phase: 1, telemetry });
  app.get('/api/v1/creators/:id', (_req, res) => res.json({ ok: true })); finishApp(app);
  await request(app).get(`/api/v1/creators/${id}?email=private@example.com`).expect(200);
  assert.equal(calls, 0);
  assert.equal(telemetry.recent()[0].action, 'GET /api/v1/creators/:id');
  await wait(1100); assert.ok(calls >= 1);
  await request(app).get('/api/v1/creators/another').expect(200);
});

test('autorización exige usuario validado y booleano is_admin estricto; falla cerrada', async () => {
  const env = { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'public' };
  for (const [flag, expected] of [[true, true], [false, false], ['true', false], [null, false]]) {
    let calls = 0;
    const access = createMonitorAccess(env, async (url) => { calls++; return new Response(JSON.stringify(url.includes('/auth/') ? { id } : [{ is_admin: flag }])); });
    assert.equal(await access.authorize('valid'), expected); assert.equal(calls, 2);
    assert.equal(await access.authorize(undefined), false);
  }
  const rejected = createMonitorAccess(env, async () => new Response('{}', { status: 401 }));
  assert.equal(await rejected.authorize('forged'), false);
});

test('colector conserva 50 eventos, deduplica reintentos y no infla ni retrocede el contador', () => {
  const telemetry = createTelemetry('aquarium-ecosystem-service'), hub = createMonitorHub(telemetry);
  const events = Array.from({ length: 25 }, () => sanitizeEvent({ source: 'Drawing Service', action: 'Moderar dibujo', status: 403 }));
  const payload = { service: 'drawing-processing-service', events, blocked: 25, startedAt: '2026-11-29T00:00:00.000Z' };
  assert.equal(hub.ingest(payload), true); hub.ingest(payload);
  assert.equal(hub.events().length, 25); assert.equal(hub.blocked().total, 25);
  for (let n = 0; n < 80; n++) telemetry.emit({ status: 200 });
  assert.equal(hub.events().length, 50); assert.equal(hub.blocked().total, 25);
  hub.ingest({ ...payload, events: [], blocked: 20 }); assert.equal(hub.blocked().total, 25);
  hub.ingest({ ...payload, events: [], blocked: 0, startedAt: '2026-11-29T01:00:00.000Z' }); assert.equal(hub.blocked().total, 0);
  hub.ingest(payload); assert.equal(hub.blocked().total, 0);
  hub.close();
});

test('rechazo real conserva HTTP 422, suma un bloqueo semántico y no escribe imágenes/peces', async () => {
  const telemetry = createTelemetry('drawing-processing-service');
  let writes = 0;
  const repository = { getCreator: async () => ({ id }), findFish: async () => null, upload: async () => { writes++; }, insertFish: async () => { writes++; } };
  const app = createDrawingApp({ telemetry, repository, authClient: { auth: { getUser: async () => ({ data: { user: { id } } }) } }, moderator: { ready: true, simulated: false, check: async () => ({ approved: false }) } });
  const png = await sharp({ create: { width: 10, height: 10, channels: 4, background: '#ff8080' } }).png().toBuffer();
  await request(app).post('/api/v1/drawings').set('Authorization', 'Bearer test').field('name', 'Test').field('submission_id', other).attach('image', png, { filename: 'fish.png', contentType: 'image/png' }).expect(422);
  assert.equal(writes, 0); assert.equal(telemetry.snapshot().blocked, 1);
  assert.ok(telemetry.recent().some((event) => event.status === '403 BLOCKED'));
  assert.ok(telemetry.recent().some((event) => event.status === '422 ERROR'));
  assert.doesNotMatch(JSON.stringify(telemetry.recent()), new RegExp(`${id}|${other}|Bearer|Test`));
});

test('ingesta interna y health privado no aceptan clientes públicos ni JWT comunes', async (t) => {
  const telemetry = createTelemetry('aquarium-ecosystem-service');
  const ecosystem = { events: new EventEmitter(), snapshot: () => ({ fish: [] }), stop() {} };
  const service = createAquariumServer({ ecosystem, telemetry, serviceToken: 'internal-secret', monitorAccess: { authorize: async (token) => token === 'admin' } });
  t.after(() => service.close());
  await request(service.app).get('/api/v1/monitor/health').expect(403);
  await request(service.app).get('/api/v1/monitor/health').set('Authorization', 'Bearer normal').expect(403);
  await request(service.app).get('/api/v1/monitor/health').set('Authorization', 'Bearer admin').expect(200);
  await request(service.app).post('/api/v1/monitor/ingest').send({}).expect(403);
  await request(service.app).post('/api/v1/monitor/ingest').set('Authorization', 'Bearer internal-secret').send({ service: 'auth-user-service', events: [{ id: randomUUID(), action: 'HTTP request', status: 200 }] }).expect(202);
});

test('Socket.io: público/usuario normal no reciben eventos; admin recibe historial y revocación corta el acceso', async (t) => {
  const server = createServer(), sockets = new Server(server), telemetry = createTelemetry('aquarium-ecosystem-service'), hub = createMonitorHub(telemetry);
  let allowed = true;
  const close = attachMonitor(sockets, hub, { authorize: async (token) => token === 'admin' && allowed, counts: async () => ({ fish: 5, saved: 7 }) }, { refreshMs: 100 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const clients = [];
  function client(path, token) { const socket = io(url + path, { forceNew: true, autoConnect: false, transports: ['websocket'], reconnection: false, auth: { token } }); clients.push(socket); return socket; }
  t.after(() => { clients.forEach((socket) => socket.close()); close(); sockets.close(); });
  const publicClient = client('', ''), normal = client('/monitor', 'normal'), admin = client('/monitor', 'admin');
  let leaked = 0; publicClient.on('monitor:event', () => leaked++).on('monitor:history', () => leaked++);
  const connected = once(publicClient, 'connect'); publicClient.connect(); await connected;
  const denied = once(normal, 'connect_error'); normal.connect(); assert.equal((await denied).data.code, 'ADMIN_REQUIRED');
  telemetry.emit({ action: 'Pez añadido', status: 200 });
  const history = once(admin, 'monitor:history'), counts = once(admin, 'monitor:counts'); admin.connect();
  assert.equal((await history).length, 1); assert.equal((await counts).saved, 7);
  const event = once(admin, 'monitor:event'); telemetry.emit({ action: 'Pez añadido', status: 200 });
  assert.equal((await event).action, 'Pez añadido'); assert.equal(leaked, 0);
  const revoked = once(admin, 'disconnect'); allowed = false; await revoked;
  assert.equal(admin.connected, false); assert.equal(leaked, 0);
});

test('SQL: sin autoescalada; contador global solo para admin, colección sigue privada', async (t) => {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec(`create role anon nologin; create role authenticated nologin; create schema auth;
    create table auth.users (id uuid primary key, raw_user_meta_data jsonb default '{}'::jsonb);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid$$;
    grant usage on schema auth to anon, authenticated; grant execute on function auth.uid() to anon, authenticated;`);
  await db.exec(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));
  const sql = await readFile(new URL('../services/aquarium-ecosystem-service/sql/monitor-soa.sql', import.meta.url), 'utf8');
  await db.exec(sql); await db.exec(sql);
  await db.query('insert into auth.users(id) values ($1),($2)', [id, other]);
  await db.query('update public.profiles set is_admin=true where id=$1', [id]);
  await db.query("insert into public.fish(id,name,image_url,creator_id) values ($1,'Fish','https://example.com/f.png',$2)", [id, other]);
  await db.query('insert into public.personal_aquarium_fish(user_id,fish_id) values ($1,$2)', [other, id]);
  async function asUser(user, query) {
    await db.exec('begin; set local role authenticated;');
    try { await db.query("select set_config('request.jwt.claim.sub',$1,true)", [user]); return await db.query(query); }
    finally { await db.exec('rollback'); }
  }
  await assert.rejects(asUser(other, 'update public.profiles set is_admin=true'), /permission/i);
  await assert.rejects(asUser(other, 'select public.soa_monitor_counts()'), /Administrator/i);
  await asUser(other, "update public.profiles set bio='still editable' where id=auth.uid()");
  assert.equal((await asUser(id, 'select * from public.personal_aquarium_fish')).rows.length, 0);
  assert.deepEqual((await asUser(id, 'select public.soa_monitor_counts() as counts')).rows[0].counts, { fish: 1, saved: 1 });
});
