# Monitor SOA de Fish Tank

## Arquitectura inspeccionada

- `auth-user-service`: Express, `/api/v1/session`, `/api/v1/me`, `/api/v1/creators` y `/api/v1/creators/:id`. El registro/login se hace directamente entre React y Supabase Auth; no se intercepta ni se inventa esa actividad. Se observan las verificaciones de sesión del backend.
- `drawing-processing-service`: `POST /api/v1/drawings`, recorte PNG → Sightengine → Supabase Storage → tabla `fish`. `GET /api/v1/capabilities` expone disponibilidad.
- `aquarium-ecosystem-service`: `GET /api/v1/aquarium`, `GET /api/v1/weather`; Socket.io público para `aquarium:snapshot`, `fish:added`, `weather:updated`; namespace interno `/publishers` autenticado con `ECOSYSTEM_SERVICE_TOKEN` para `fish:published`.
- `gallery-collection-service`: `/api/personal-aquarium[/:fishId]`, `/api/creators/:id/fish`, con alias `/api/v1`.
- Frontend: React + HashRouter. `config.authServiceUrl`, `drawingServiceUrl`, `aquariumServiceUrl`, `galleryServiceUrl` proceden respectivamente de `VITE_AUTH_USER_SERVICE_URL`, `VITE_DRAWING_PROCESSING_SERVICE_URL`, `VITE_AQUARIUM_ECOSYSTEM_SERVICE_URL`, `VITE_GALLERY_COLLECTION_SERVICE_URL`. Se conservan `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` (o `VITE_SUPABASE_ANON_KEY`) y el modo de desarrollo `VITE_LAN_MODE`. El monitor no introduce ninguna URL de frontend ni modifica Vite o el workflow de Pages.

## Activación

1. Ejecutar **completo** `services/aquarium-ecosystem-service/sql/monitor-soa.sql` en Supabase SQL Editor como postgres. Incluye el ALTER TABLE, protección de columna y la función de totales. Es idempotente y no elimina datos.
2. Asignar administrador desde SQL Editor, sustituyendo el nombre:

   ```sql
   update public.profiles set is_admin = true where username = 'TU_USERNAME';
   ```

   No se asigna administrador desde metadatos de registro ni desde el navegador. `PATCH /api/v1/me` sigue aceptando solamente username, avatar_color y bio.
3. En local, auth y gallery deben tener `AQUARIUM_ECOSYSTEM_SERVICE_URL` y el mismo `ECOSYSTEM_SERVICE_TOKEN` ya usado por drawing/aquarium. Usar la URL del backend del entorno local. Si faltan, las acciones siguen funcionando y no se envía telemetría al colector.
4. En Render, sincronizar el Blueprint actualizado para dar esas dos variables también a auth y gallery. Las referencias `fromService` reutilizan el token existente; no crean otra credencial pública. Desplegar los cuatro servicios y el frontend por el flujo habitual de GitHub Actions. No hacen falta nuevas variables `VITE_...`.
5. Recargar la sesión/página. El administrador verá el botón **Monitor SOA** en la pecera y podrá acceder a `/#/monitor-soa`. Una cuenta normal o un visitante se redirige a `/#/pecera`.

El SQL se entrega para ejecutarlo; modificar estos archivos no aplica la migración en Supabase ni publica automáticamente un despliegue.

## Transporte, aislamiento y permisos

Cada servicio mantiene 50 eventos y una cola de envío de máximo 50. La cola envía lotes cada segundo al endpoint interno `POST /api/v1/monitor/ingest` de aquarium con el token de servicio. Las peticiones de negocio no esperan al colector. Un fallo de red se reintenta con timeout y memoria limitada; pueden descartarse eventos durante una caída prolongada. Ingesta y acciones de usuarios tienen presupuestos de rate limit separados.

Aquarium conserva los últimos 50 eventos agregados, deduplica reintentos y los transmite solamente en el namespace `/monitor`, sala `soa-monitor-room`. El handshake exige `auth: { token: JWT_DE_SUPABASE }`. Supabase Auth valida el JWT y una consulta de perfil comprueba `is_admin === true`. Se revalida cada 15 segundos, se deja temporalmente la sala durante esa comprobación y se corta la conexión ante revocación, expiración o fallo de autorización. Los clientes públicos nunca entran en esa sala. El token interno de servicios no concede acceso como administrador.

`GET /api/v1/monitor/health` en cada servicio exige igualmente JWT de administrador. La verificación usa la clave pública y el JWT, no la clave secreta. La RPC `soa_monitor_counts` comprueba el administrador antes de obtener dos agregados globales: no permite leer colecciones ajenas. RLS sigue intacto.

Los eventos solo contienen un UUID aleatorio del evento, timestamp, nombres de origen/destino de una lista cerrada, acciones constantes, estado y latencia. Los parámetros de rutas se sustituyen por `:id`/`:fishId`; nunca se envían cuerpos, nombres de peces, emails, IDs de usuarios, tokens, query strings, URLs privadas ni stack traces. La etiqueta «Móvil QR» indica un envío desde interfaz táctil; no identifica al usuario ni prueba que haya escaneado el QR.

## Cómo interpretar los indicadores

- **Servicios:** sondeos administrativos mientras el monitor está montado, aproximadamente cada 15 s (más duración de comprobación); ms medidos de ida y vuelta incluyendo autenticación. Un timeout muestra «Inactivo / sin respuesta», también posible durante el arranque del alojamiento gratuito.
- **APIs externas:** última llamada real observada, con hora y latencia HTTP. No se hacen llamadas artificiales a Sightengine ni a OpenWeather para gastar cuota. «Sin lectura» y «Lectura antigua» no equivalen a caída. OpenWeather caduca a los 20 min; el resto a los 5 min. Un HTTP correcto indica disponibilidad, no necesariamente aprobación de un dibujo.
- **Contadores de Supabase:** peces y filas guardadas en colecciones, consultados cada 15 s mientras existe un monitor. Una adopción del mismo pez por dos personas cuenta como dos guardados. No se calcula el total usando el límite de 200 peces de la exhibición.
- **Bloqueos:** acumulados en memoria del proceso de dibujos, independientes del historial de 50 eventos; reinician con ese proceso. El monitor recibe el acumulado al llegar actividad del servicio. «—» significa que aún no hay lectura, no cero.
- El rechazo de imágenes conserva su HTTP **422** original; se añade un evento semántico **403 BLOCKED** de «Moderar dibujo». Un 403 por CORS o permisos no incrementa los bloqueos. No existe moderación de nombres en el flujo actual y no se añade como parte del monitor.
- Los eventos son una secuencia temporal de pasos, no una traza distribuida con identificadores de usuario o petición. Acciones simultáneas pueden intercalarse.

## Prueba de aceptación

1. Administrador: abrir panel sin salir de la pecera y página completa; comprobar historial y auto-scroll; desmarcarlo para revisar actividad.
2. Desde otra sesión, publicar un pez aprobado; observar verificación, moderación, almacenamiento y aviso WS. Debe subir el total de peces en el siguiente intervalo.
3. Guardar/quitar un pez ajeno; comprobar el total de guardados. Un rechazo real de moderación debe sumar un bloqueo y conservar el comportamiento habitual del lienzo.
4. Usuario normal/visitante: el botón no aparece y la ruta directa redirige. Un cliente Socket.io con token normal o inválido recibe `ADMIN_REQUIRED` sin historial.
5. Retirar `is_admin` desde SQL: el monitor se desconecta en la próxima revalidación (máximo unos 15 s más la consulta). Las funciones normales siguen disponibles.
6. Apagar temporalmente el colector en local: los otros servicios siguen respondiendo. Al recuperarlo, se entrega la cola limitada sin duplicar sus eventos.

Pruebas automatizadas: `pnpm test`. Compilación: `pnpm build`. Las pruebas del monitor incluyen PostgreSQL real en PGlite para permisos y RPC, clientes Socket.io reales con usuarios simulados y aislamiento de fallos del colector.

Referencias: [salas Socket.io](https://socket.io/docs/v4/rooms/), [middleware de conexión](https://socket.io/docs/v4/middlewares), [privilegios PostgreSQL](https://www.postgresql.org/docs/18/ddl-priv.html).
