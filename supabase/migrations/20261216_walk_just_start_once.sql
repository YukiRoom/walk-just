-- Existing clients keep the two-argument RPC. No backfill or new table grants.
begin;
alter table public.walk_just_event_attempts add column if not exists request_id uuid;
create unique index if not exists walk_just_attempt_request
  on public.walk_just_event_attempts(user_id, request_id) where request_id is not null;

create or replace function public.walk_just_start_once(
  p_event_id uuid, p_mode text, p_request_id uuid, p_user_id uuid
) returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_id uuid;
begin
  if v_uid is null or p_user_id is distinct from v_uid then
    raise exception 'walk_just:session_changed' using errcode = '42501';
  end if;
  if p_request_id is null or p_mode is null then
    raise exception 'walk_just:invalid_request' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text || p_request_id::text, 0));
  select id into v_id from public.walk_just_event_attempts
    where user_id = v_uid and request_id = p_request_id;
  if found then
    if not exists (
      select 1 from public.walk_just_event_attempts a
      join public.walk_just_events e on e.id = a.event_id
      join public.walk_just_event_entries t on t.id = a.entry_id
      where a.id = v_id and a.event_id = p_event_id and a.mode = p_mode
        and a.submitted_at is null and t.status = 'approved'
        and e.ended_at is null and now() >= e.starts_at and now() < e.ends_at
        and e.modes in ('both', p_mode)
        and (e.attempt_policy = 'best' or not exists (
          select 1 from public.walk_just_event_results r
          where r.event_id = p_event_id and r.user_id = v_uid and r.mode = p_mode
        ))
    ) then
      raise exception 'walk_just:invalid_request' using errcode = '22023';
    end if;
    return v_id;
  end if;
  v_id := public.walk_just_start_event_attempt(p_event_id, p_mode);
  update public.walk_just_event_attempts set request_id = p_request_id where id = v_id;
  return v_id;
end;
$$;
revoke all on function public.walk_just_start_once(uuid,text,uuid,uuid) from public, anon;
grant execute on function public.walk_just_start_once(uuid,text,uuid,uuid) to authenticated;
notify pgrst, 'reload schema';
commit;