import { readServerConfig, startService, createMonitorRuntime } from '@fish-tank/service-core';
import { createGalleryApp } from './app.js';
import { createSupabaseClients } from './supabase.js';

const config = readServerConfig(process.env, 3004);
const monitor = createMonitorRuntime('gallery-collection-service');
startService(createGalleryApp({ ...config, ...monitor, ...createSupabaseClients(process.env) }), config, 'gallery-collection-service', monitor.close);
