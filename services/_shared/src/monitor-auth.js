const nativeFetch = globalThis.fetch;
export function createMonitorAccess(env, fetchImpl = nativeFetch) {
  const base = env.SUPABASE_URL?.replace(/\/+$/, '');
  const apikey = env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_ANON_KEY;
  async function read(path, token, options = {}) {
    if (!base || !apikey) throw new Error('Monitor no configurado');
    const response = await fetchImpl(`${base}${path}`, { ...options, headers: { apikey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('Acceso no disponible');
    return response.json();
  }
  return {
    async authorize(token) {
      if (typeof token !== 'string' || token.length > 8192 || !token) return false;
      try {
        // Validate with Supabase Auth, never trust client claims or decode-only JWTs.
        const user = await read('/auth/v1/user', token);
        if (!/^[0-9a-f-]{36}$/i.test(user?.id || '')) return false;
        const rows = await read(`/rest/v1/profiles?select=is_admin&id=eq.${user.id}`, token);
        return rows?.[0]?.is_admin === true;
      } catch { return false; }
    },
    async counts(token) {
      const result = await read('/rest/v1/rpc/soa_monitor_counts', token, { method: 'POST', body: '{}' });
      if (!Number.isSafeInteger(result?.fish) || !Number.isSafeInteger(result?.saved)) throw new Error('Contadores no disponibles');
      return { fish: result.fish, saved: result.saved };
    },
  };
}
