import { useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { config } from '../lib/config.js';

export const monitorServices = [
  ['Auth Service', config.authServiceUrl], ['Drawing Service', config.drawingServiceUrl],
  ['Aquarium Service', config.aquariumServiceUrl], ['Gallery Service', config.galleryServiceUrl],
];
const external = ['Supabase', 'Supabase Auth', 'Supabase Storage', 'Sightengine API', 'OpenWeather API'];
export function useMonitor(token) {
  const [events, setEvents] = useState([]), [counts, setCounts] = useState(null);
  const [health, setHealth] = useState([]), [connection, setConnection] = useState('Conectando…');
  const [denied, setDenied] = useState(false);
  useEffect(() => {
    if (!token) return;
    let stopped = false, timer;
    const controller = new AbortController();
    const observations = new Map();
    setEvents([]); setCounts(null); setDenied(false);
    function remember(event) {
      if (external.includes(event.target) && (!observations.has(event.target) || observations.get(event.target).timestamp <= event.timestamp)) observations.set(event.target, event);
    }
    function merge(batch) {
      batch.forEach(remember);
      setEvents((previous) => [...new Map([...previous, ...batch].map((event) => [event.id, event])).values()].slice(-50));
    }
    const socket = config.aquariumServiceUrl ? io(`${config.aquariumServiceUrl}/monitor`, {
      auth: { token }, forceNew: true, autoConnect: false, reconnectionDelayMax: 5000,
    }) : null;
    socket?.on('connect', () => setConnection('En vivo'));
    socket?.on('disconnect', () => setConnection('Reconectando…'));
    socket?.on('connect_error', (error) => {
      if (error.data?.code === 'ADMIN_REQUIRED') setDenied(true);
      else setConnection('Servicio no disponible · reintentando');
    });
    socket?.on('monitor:denied', () => setDenied(true));
    socket?.on('monitor:history', merge);
    socket?.on('monitor:event', (event) => merge([event]));
    socket?.on('monitor:counts', setCounts);
    socket?.connect();
    if (!socket) setConnection('Servicio de pecera sin configurar');
    async function checkHealth() {
      const rows = await Promise.all(monitorServices.map(async ([name, url]) => {
        if (!url) return { name, state: 'Sin configurar' };
        const start = performance.now();
        try {
          const response = await fetch(`${url}/api/v1/monitor/health`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]),
          });
          if (!response.ok) throw new Error();
          const { data } = await response.json();
          data.dependencies?.forEach(remember);
          return { name, state: data.status === 'ok' ? 'Activo' : 'Configuración pendiente', latencyMs: Math.round(performance.now() - start), timestamp: new Date().toISOString() };
        } catch { return { name, state: 'Inactivo / sin respuesta' }; }
      }));
      if (stopped) return;
      setHealth(rows); timer = setTimeout(checkHealth, 15_000);
    }
    void checkHealth();
    // Dependency observations are refreshed by actual traffic, not synthetic API calls.
    const dependencyTimer = setInterval(() => {
      if (stopped) return;
      setHealth((rows) => [...rows.filter((row) => !external.includes(row.name)), ...external.map((name) => {
        const event = observations.get(name);
        const expired = event && Date.now() - Date.parse(event.timestamp) > (name === 'OpenWeather API' ? 1_200_000 : 300_000);
        return { name, state: !event ? 'Sin lectura' : expired ? 'Lectura antigua' : Number.parseInt(event.status) < 400 ? 'Activo' : 'Error en última llamada', latencyMs: event?.latencyMs, timestamp: event?.timestamp, external: true };
      })]);
    }, 1000);
    return () => { stopped = true; clearTimeout(timer); clearInterval(dependencyTimer); controller.abort(); socket?.removeAllListeners(); socket?.disconnect(); };
  }, [token]);
  return { events, counts, health, connection, denied };
}
