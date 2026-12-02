// Performance benchmark of the database, on the REAL migrations (PGlite, in-process Postgres).
//   npm run bench:db                 -> 5 000 and 100 000 rides
//   RIDES=20000 npm run bench:db     -> a single scale
// It loads a realistic volume, then times every query / RPC the apps run, as the real roles
// (client, Boda, admin) with RLS ON, and prints the query plans that scan whole tables.
// PGlite is single-threaded WASM, so absolute numbers are higher than a real Postgres: compare the
// numbers BETWEEN scales and between queries, not against a stopwatch.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = fs.readdirSync(path.join(here, '..', 'migrations')).filter((f) => f.endsWith('.sql')).sort();
const SCALES = process.env.RIDES ? [Number(process.env.RIDES)] : [5_000, 100_000];
const N_BODAS = 300, N_CLIENTS = 3_000, N_ONLINE = 80;
const RUNS = 15;

const ms = (t) => Math.round(t * 10) / 10;
const stats = (a) => { const s = [...a].sort((x, y) => x - y); return { med: s[Math.floor(s.length / 2)], p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] }; };

async function build(rides) {
  const db = new PGlite();
  await db.exec(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    create schema auth; create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to anon, authenticated; grant execute on function auth.uid() to anon, authenticated;
    grant usage on schema public to anon, authenticated;
    alter default privileges in schema public grant all on tables to anon, authenticated;
    alter default privileges in schema public grant execute on functions to anon, authenticated;`);
  for (const m of MIGRATIONS) await db.exec(fs.readFileSync(path.join(here, '..', 'migrations', m), 'utf8'));

  const t0 = performance.now();
  await db.exec(`
    set session_replication_role = replica;  -- bulk load: skip triggers (counted/suspect are written directly)
    insert into auth.users select ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid from generate_series(1, ${N_BODAS + N_CLIENTS + 1}) i;
    insert into profiles (id, role, name, phone, language)
      select ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
             case when i = 1 then 'admin' when i <= ${N_BODAS + 1} then 'boda' else 'client' end::user_role,
             'User ' || i, case when i = 1 then null else '+2547' || lpad(i::text, 8, '0') end, case when i % 2 = 0 then 'sw' else 'en' end
      from generate_series(1, ${N_BODAS + N_CLIENTS + 1}) i;
    insert into boda_profiles (user_id, plate, status, is_available, rating_avg, rating_count)
      select ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid, 'KM' || lpad(i::text, 4, '0') || 'A', 'approved', i <= ${N_ONLINE + 1}, 4.2, 30
      from generate_series(2, ${N_BODAS + 1}) i;
    insert into boda_locations (boda_id, lat, lng, updated_at)
      select ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid, -1.0 + random() * 0.01, 34.87 + random() * 0.01, now() from generate_series(2, ${N_ONLINE + 1}) i;
    insert into boda_daily_activity (boda_id, day, pings)
      select ('00000000-0000-4000-8000-' || lpad(b::text, 12, '0'))::uuid, (current_date - d), 300 from generate_series(2, ${N_BODAS + 1}) b, generate_series(0, 89) d;
    insert into rides (client_id, boda_id, status, pickup_lat, pickup_lng, requested_at, expires_at, accepted_at, arrived_at, completed_at,
                       boda_confirmed, client_confirmed, counted, counted_at, suspect, rating, client_name, boda_name, boda_plate)
      select c.id, b.id, s.st::ride_status, -1.0, 34.87, s.t, s.t + interval '2 minutes',
             case when s.st in ('completed') then s.t + interval '40 seconds' end, case when s.st in ('completed') then s.t + interval '5 minutes' end,
             case when s.st = 'completed' then s.t + interval '14 minutes' end,
             s.st = 'completed', s.st = 'completed', s.st = 'completed', case when s.st = 'completed' then s.t + interval '15 minutes' end,
             random() < 0.03, case when s.st = 'completed' and random() < .5 then 1 + floor(random() * 5)::int end, 'Client', 'Boda', 'KM0000A'
      from (select i, now() - (random() * interval '90 days') as t,
                   (array['completed','completed','completed','completed','completed','completed','completed','declined','expired','cancelled'])[1 + floor(random() * 10)::int] as st
            from generate_series(1, ${rides}) i) s
      join lateral (select ('00000000-0000-4000-8000-' || lpad((${N_BODAS + 2} + (s.i::bigint * 7919) % ${N_CLIENTS})::text, 12, '0'))::uuid as id) c on true
      join lateral (select ('00000000-0000-4000-8000-' || lpad((2 + (s.i::bigint * 104729) % ${N_BODAS})::text, 12, '0'))::uuid as id) b on true;
    set session_replication_role = origin;
    analyze;`);
  return { db, loadMs: performance.now() - t0 };
}

const BODA = '00000000-0000-4000-8000-000000000002';
const CLIENT = `00000000-0000-4000-8000-${String(N_BODAS + 2).padStart(12, '0')}`;
const ADMIN = '00000000-0000-4000-8000-000000000001';

async function timeAs(db, uid, sql) {
  const times = [];
  for (let i = 0; i < RUNS; i++) {
    await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${uid}', false);`);
    const t = performance.now();
    try { await db.query(sql); } catch (e) { await db.exec('reset role'); return { err: e.message.slice(0, 60) }; }
    times.push(performance.now() - t);
    await db.exec(`reset role; select set_config('request.jwt.claim.sub','',false);`);
  }
  return stats(times);
}

const QUERIES = [
  ['client', CLIENT, 'sweep_rides()  [every app, every 30 s]', `select sweep_rides()`],
  ['client', CLIENT, 'available_bodas()  [client list, every 15 s]', `select * from available_bodas()`],
  ['client', CLIENT, 'my rides, last 36 h  [client, every 10 s]', `select * from rides where client_id = '${CLIENT}' and requested_at >= now() - interval '36 hours' order by requested_at desc limit 100`],
  ['boda', BODA, 'my rides, last 36 h  [Boda, every 10 s]', `select * from rides where boda_id = '${BODA}' and requested_at >= now() - interval '36 hours' order by requested_at desc limit 100`],
  ['boda', BODA, 'update_location()  [Boda, every 12 s]', `select update_location(-1.0035, 34.8767, 10)`],
  ['client', CLIENT, 'catalogue read', `select * from catalog_items order by category, sort_order`],
  ['admin', ADMIN, 'admin_overview()  [every 30 s]', `select admin_overview()`],
  ['admin', ADMIN, 'admin_daily_series(14)', `select * from admin_daily_series(14)`],
  ['admin', ADMIN, 'admin_boda_stats()  [every 30 s]', `select * from admin_boda_stats()`],
  ['admin', ADMIN, 'admin rides list, 7 days, limit 500', `select * from rides where requested_at >= now() - interval '7 days' order by requested_at desc limit 500`],
  ['admin', ADMIN, 'admin rides list, 30 days, limit 500', `select * from rides where requested_at >= now() - interval '30 days' order by requested_at desc limit 500`],
  ['admin', ADMIN, 'admin_alerts_count()  [every 10 s]', `select admin_alerts_count()`],
  ['admin', ADMIN, 'admin_shopping_problems()', `select * from admin_shopping_problems()`],
];

for (const rides of SCALES) {
  const { db, loadMs } = await build(rides);
  console.log(`\n=== ${rides.toLocaleString()} rides, ${N_BODAS} Bodas (${N_ONLINE} online), ${N_CLIENTS} clients  (loaded in ${Math.round(loadMs / 1000)} s) ===`);
  console.log('median ms   p95 ms   query');
  const slow = [];
  for (const [, uid, label, sql] of QUERIES) {
    const r = await timeAs(db, uid, sql);
    if (r.err) { console.log(`   n/a             ${label}   (${r.err})`); continue; }
    console.log(`${String(ms(r.med)).padStart(9)} ${String(ms(r.p95)).padStart(8)}   ${label}`);
    if (r.med > 40) slow.push([label, r.med]);
  }
  // plans of the housekeeping statements run by EVERY open app every 30 s
  const plans = [
    ['expire unanswered', `explain select 1 from rides where status = 'requested' and expires_at <= now()`],
    ['auto-confirm', `explain select 1 from rides where status = 'completed' and boda_confirmed and not client_confirmed and completed_at <= now() - interval '30 min'`],
    ['cancel stuck rides', `explain select 1 from rides where status in ('accepted','arrived') and accepted_at <= now() - interval '6 hours'`],
  ];
  for (const [name, sql] of plans) {
    const plan = (await db.query(sql)).rows.map((r) => r['QUERY PLAN']).join(' | ');
    const seq = /Seq Scan on rides/.test(plan);
    console.log(`  plan ${name.padEnd(20)} ${seq ? '⚠ SEQUENTIAL SCAN of all rides' : 'uses an index'}`);
  }
  if (slow.length) console.log('  slow (>40 ms):', slow.map(([l, m]) => `${l.split('  ')[0]} ${ms(m)} ms`).join(', '));
  await db.close();
}
