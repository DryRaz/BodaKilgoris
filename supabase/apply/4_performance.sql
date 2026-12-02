-- =============================================================================
-- Boda Kilgoris — PRODUCTION: performance (same content as migrations/20261124000000_performance.sql).
-- Paste the whole file in the Supabase SQL Editor and run it. Idempotent, no data is changed.
-- Performance: keep the hot paths flat as the rides table grows.
--
-- Measured with `npm run bench:db` (100 000 rides, real migrations):
--   sweep_rides()          2.7 ms (5 000 rides) -> 51 ms   it runs from EVERY open app every 30 s
--   admin_daily_series(14) 11 ms               -> 120 ms   it read ALL history to show 14 days
-- Nothing here changes behaviour: same results, same rules, same permissions.
-- Safe to run twice (IF NOT EXISTS / CREATE OR REPLACE).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Partial indexes for the three housekeeping statements of run_sweep().
--    They are tiny (only open rows are indexed) and let each statement find its rows
--    without reading the whole rides table.
-- -----------------------------------------------------------------------------
-- completed by the Boda, not yet confirmed by the client (auto-confirmation after 30 min)
create index if not exists rides_unconfirmed_idx
  on public.rides (completed_at)
  where status = 'completed' and boda_confirmed and not client_confirmed;

-- requests nobody answered yet (expiry after 2 min)
create index if not exists rides_open_requests_idx
  on public.rides (expires_at)
  where status = 'requested';

-- rides / orders in progress (cancelled by the system after 6 h)
create index if not exists rides_running_idx
  on public.rides (accepted_at)
  where status in ('accepted', 'arrived', 'shopping', 'purchased', 'delivering');

-- -----------------------------------------------------------------------------
-- 2. run_sweep(): same five steps, but
--    * only ONE sweep runs at a time: when many phones call sweep_rides() together, the others
--      return immediately instead of queueing behind the same UPDATEs (the winner does the work
--      for everybody, and its changes reach the apps through Realtime / their next refresh);
--    * the status lists are written out so the partial indexes above are used.
-- -----------------------------------------------------------------------------
create or replace function public.run_sweep()
returns void language plpgsql security definer set search_path = public as $$
begin
  if not pg_try_advisory_xact_lock(hashtext('boda.run_sweep')) then
    return;
  end if;

  -- 1. requests nobody answered
  update public.rides set status = 'expired'
   where status = 'requested' and expires_at <= now();

  -- 2. client did not confirm in time -> auto-confirm (flagged)
  update public.rides
     set client_confirmed = true, auto_confirmed = true
   where status = 'completed' and boda_confirmed and not client_confirmed
     and completed_at <= now() - make_interval(mins => public.setting_num('auto_confirm_minutes', 30)::int);

  -- 3. rides / orders that never finished
  update public.rides set status = 'cancelled', cancelled_by = 'system'
   where status in ('accepted', 'arrived', 'shopping', 'purchased', 'delivering')
     and accepted_at <= now() - make_interval(hours => public.setting_num('max_active_ride_hours', 6)::int);

  -- 4. Bodas that went silent (app closed / phone off) are no longer "available"
  update public.boda_profiles bp
     set is_available = false, available_since = null
   where bp.is_available
     and coalesce((select l.updated_at from public.boda_locations l where l.boda_id = bp.user_id),
                  bp.available_since)
         < now() - make_interval(mins => public.setting_num('stale_available_minutes', 15)::int);

  -- 5. no location kept for a Boda who is neither available nor in a running ride
  delete from public.boda_locations l
   where not exists (select 1 from public.boda_profiles bp where bp.user_id = l.boda_id and bp.is_available)
     and not exists (select 1 from public.rides r
                      where r.boda_id = l.boda_id
                        and r.status in ('accepted', 'arrived', 'shopping', 'purchased', 'delivering'));
end $$;

-- -----------------------------------------------------------------------------
-- 3. admin_daily_series(): read only the days that are displayed, not the whole history.
-- -----------------------------------------------------------------------------
create or replace function public.admin_daily_series(p_days int default 30, p_type text default 'ride')
returns table (
  day date, requests int, accepted int, completed int,
  counted int, counted_clean int, suspect int, active_bodas int)
language plpgsql stable security definer set search_path = public as $$
#variable_conflict use_column
declare
  -- first displayed day, as a Nairobi midnight
  v_from timestamptz := ((public.nairobi_day(now()) - (greatest(p_days, 1) - 1))::timestamp) at time zone 'Africa/Nairobi';
begin
  if not public.is_admin() then raise exception 'forbidden'; end if;
  return query
  with days as (
    select d::date as day
    from generate_series(public.nairobi_day(now()) - (greatest(p_days, 1) - 1),
                         public.nairobi_day(now()), interval '1 day') d
  ),
  req as (
    select public.nairobi_day(requested_at) as day,
           count(*) as requests,
           count(*) filter (where accepted_at is not null) as accepted
    from public.rides where type = p_type and requested_at >= v_from group by 1
  ),
  done as (
    select public.nairobi_day(completed_at) as day,
           count(*) as completed,
           count(*) filter (where counted) as counted,
           count(*) filter (where counted and not suspect) as counted_clean,
           count(*) filter (where suspect) as suspect
    from public.rides where completed_at >= v_from and type = p_type group by 1
  ),
  act as (
    select a.day, count(*) as active_bodas
    from public.boda_daily_activity a where a.day >= public.nairobi_day(v_from) group by 1
  )
  select d.day,
         coalesce(req.requests, 0)::int, coalesce(req.accepted, 0)::int,
         coalesce(done.completed, 0)::int, coalesce(done.counted, 0)::int,
         coalesce(done.counted_clean, 0)::int, coalesce(done.suspect, 0)::int,
         coalesce(act.active_bodas, 0)::int
  from days d
  left join req  on req.day  = d.day
  left join done on done.day = d.day
  left join act  on act.day  = d.day
  order by d.day;
end $$;
