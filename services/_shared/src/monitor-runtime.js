import { createTelemetry, observeFetch, forwardTelemetry } from './telemetry.js';
import { createMonitorAccess } from './monitor-auth.js';

export function createMonitorRuntime(service, env = process.env) {
  const telemetry = createTelemetry(service);
  const monitorAccess = createMonitorAccess(env);
  // Install only in the executable entrypoint, never when importing application/tests.
  // The wrapper returns the original Response and rethrows the original failure.
  globalThis.fetch = observeFetch(telemetry, env.SUPABASE_URL, globalThis.fetch);
  const close = service === 'aquarium-ecosystem-service' ? () => {} : forwardTelemetry(telemetry, {
    service, url: env.AQUARIUM_ECOSYSTEM_SERVICE_URL, token: env.ECOSYSTEM_SERVICE_TOKEN,
  });
  return { telemetry, monitorAccess, close };
}
