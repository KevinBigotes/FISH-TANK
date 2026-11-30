-- Ejecutar completo en Supabase SQL Editor como postgres. No borra datos.
begin;
alter table public.profiles
  add column if not exists is_admin boolean not null default false;

-- RLS limita filas, pero no impide cambiar columnas de la propia fila.
-- Conservar edición de perfil y prohibir autoasignación de administrador.
revoke update on public.profiles from public, anon, authenticated;
revoke update (is_admin) on public.profiles from public, anon, authenticated;
grant update (username, avatar_color, bio) on public.profiles to authenticated;

-- Solo devuelve agregados. La colección de cada usuario sigue siendo privada.
create or replace function public.soa_monitor_counts()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.profiles where id = (select auth.uid()) and is_admin = true
  ) then
    raise exception 'Administrator required' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'fish', (select count(*) from public.fish),
    'saved', (select count(*) from public.personal_aquarium_fish)
  );
end;
$$;
revoke all on function public.soa_monitor_counts() from public, anon, authenticated;
grant execute on function public.soa_monitor_counts() to authenticated;
commit;

-- Después, asigna administrador SOLO desde este SQL Editor (cambia el username):
-- update public.profiles set is_admin = true where username = 'TU_USERNAME';
