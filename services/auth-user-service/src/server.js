import { readServerConfig, startService, createMonitorRuntime } from '@fish-tank/service-core';
import { createAuthApp } from './app.js';
import { createSupabaseClients } from './supabase.js';

const config = readServerConfig(process.env, 3001);
const monitor = createMonitorRuntime('auth-user-service');
const app = createAuthApp({ ...config, ...monitor, ...createSupabaseClients(process.env) });
startService(app, config, 'auth-user-service', monitor.close);
