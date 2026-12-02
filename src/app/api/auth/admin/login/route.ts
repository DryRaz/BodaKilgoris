import { NextResponse } from 'next/server';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { jsonError, sessionTokens } from '@/lib/server/auth';
import { isBadCredentials, logError } from '@/lib/server/log';

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  const email = String(body?.email ?? '').trim().toLowerCase();
  const password = String(body?.password ?? '');
  if (!email || !password) return jsonError('invalid_admin_credentials', 401);

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error || !data.user) {
    logError('admin/login:sign-in', error, { route: 'admin/login' });
    // provider disabled / network / bad key are not "wrong password"
    return error && !isBadCredentials(error) ? jsonError('generic', 500) : jsonError('invalid_admin_credentials', 401);
  }

  const admin = createSupabaseAdminClient();
  const { data: profile, error: profileErr } = await admin.from('profiles').select('role, language').eq('id', data.user.id).maybeSingle();
  if (profileErr) {
    // The password was RIGHT: the server could not read the profile (wrong / revoked SUPABASE_SERVICE_ROLE_KEY,
    // table missing...). That is a configuration problem, not "wrong password": say so and log the cause.
    logError('admin/login:read-profile', profileErr, { route: 'admin/login' });
    await supabase.auth.signOut();
    return jsonError('generic', 500);
  }
  if (profile?.role !== 'admin') {
    logError('admin/login:not-an-admin', { message: 'signed in but profiles.role is not admin (or no profile row)' }, { route: 'admin/login', hasProfile: !!profile });
    await supabase.auth.signOut();
    return jsonError('invalid_admin_credentials', 401);
  }
  return NextResponse.json({ ok: true, language: profile.language, session: sessionTokens(data.session) });
}
