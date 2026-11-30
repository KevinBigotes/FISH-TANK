import { useEffect, useRef, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthProvider.jsx';
import { useMonitor } from './useMonitor.js';
import './monitor.css';

const time = (value) => value ? new Date(value).toLocaleTimeString('es-MX') : '—';
export function Monitor({ panel = false, onClose }) {
  const { session } = useAuth();
  const { events, counts, health, connection, denied } = useMonitor(session.access_token);
  const [follow, setFollow] = useState(true);
  const consoleRef = useRef(null);
  useEffect(() => { if (follow && consoleRef.current) consoleRef.current.scrollTop = consoleRef.current.scrollHeight; }, [events, follow]);
  useEffect(() => {
    if (!panel) return;
    const listener = (event) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', listener);
    return () => document.removeEventListener('keydown', listener);
  }, [panel, onClose]);
  if (denied) return panel ? <aside className="soa-monitor soa-panel"><p>Acceso de administrador no disponible.</p><button onClick={onClose}>Cerrar</button></aside> : <Navigate to="/pecera" replace />;
  return <section className={`soa-monitor ${panel ? 'soa-panel' : 'soa-page'}`} aria-label="Monitor SOA">
    <header className="soa-top"><div><p className="soa-kicker">FISH TANK · ADMINISTRACIÓN</p><h1>Monitor SOA</h1><p role="status"><span className={connection === 'En vivo' ? 'soa-dot ok' : 'soa-dot'} />{connection}</p></div>
      {panel ? <button autoFocus type="button" onClick={onClose} aria-label="Cerrar monitor">✕</button> : <Link to="/pecera">Volver a la pecera</Link>}
    </header>
    {panel && <Link className="soa-expand" to="/monitor-soa">Abrir monitor completo ↗</Link>}
    <div className="soa-counters">
      <article><strong>{counts?.available ? counts.fish : '—'}</strong><span>Peces creados</span></article>
      <article><strong>{counts?.available ? counts.saved : '—'}</strong><span>Peces guardados</span></article>
      <article><strong>{counts?.blocked?.total ?? '—'}</strong><span>Bloqueos de moderación</span></article>
    </div>
    <p className="soa-note">Totales consultados en Supabase cada 15 s. Bloqueos desde el arranque del servicio de dibujos{counts?.blocked?.since ? ` (${new Date(counts.blocked.since).toLocaleString('es-MX')})` : ''}; se reinician al reiniciar ese servicio. No existe filtro de nombres en el flujo actual.</p>
    {counts?.available === false && <p role="status" className="soa-warning">Contadores no disponibles. Comprueba la migración SQL y la conexión a Supabase.</p>}
    <h2>Estado de los servicios</h2>
    <div className="soa-health">{health.map((row) => <article key={row.name}>
      <span className={`soa-dot ${row.state === 'Activo' ? 'ok' : row.state.includes('Error') || row.state.includes('Inactivo') ? 'bad' : ''}`} />
      <div><strong>{row.name}</strong><small>{row.state}{row.external && ' · última llamada'}</small><small>{row.timestamp ? `Lectura ${time(row.timestamp)}` : 'Esperando actividad'}</small></div><span>{row.latencyMs != null ? `${row.latencyMs} ms` : '—'}</span>
    </article>)}</div>
    <p className="soa-note">Las APIs externas muestran llamadas reales, no sondeos que consuman cuota. Una lectura antigua no confirma disponibilidad actual. Los servicios gratuitos pueden tardar en despertar.</p>
    <div className="soa-console-title"><h2>Flujo en vivo</h2><label><input type="checkbox" checked={follow} onChange={(event) => setFollow(event.target.checked)} /> Auto-scroll</label></div>
    <div ref={consoleRef} className="soa-console" tabIndex={0} aria-label="Últimos 50 eventos de comunicación">
      {!events.length && <p>Esperando actividad de los servicios…</p>}
      {events.map((event) => <div className={`soa-event ${Number.parseInt(event.status) >= 500 ? 'error' : Number.parseInt(event.status) >= 400 ? 'blocked' : 'success'}`} key={event.id}>
        <time dateTime={event.timestamp}>{time(event.timestamp)}</time><span>[{event.source}] ➜ {event.action} ➜ <b>[{event.target}: {event.status} ({event.latencyMs} ms)]</b></span>
      </div>)}
    </div>
    <p className="soa-note">Últimos 50 eventos en memoria. La actividad puede perderse durante una desconexión o reinicio. No se muestran datos personales.</p>
  </section>;
}

export function AdminMonitorPage() {
  const { session, profile, profileLoading } = useAuth();
  if (session && (!profile || profile.id !== session.user.id) && profileLoading) return <div className="aquarium-loading">Comprobando permisos…</div>;
  if (!session || profile?.id !== session.user.id || profile?.is_admin !== true) return <Navigate to="/pecera" replace />;
  return <Monitor />;
}
