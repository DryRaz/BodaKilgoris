import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

/** Refreshes the auth cookies on every request and tells the caller who is signed in (id only). */
export async function updateSession(request: NextRequest) {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (toSet) => {
          toSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          toSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    },
  );

  // getClaims() verifies the signed JWT locally (public keys are cached) instead of asking the Auth
  // server on EVERY page navigation, and still refreshes an expired token. With the legacy shared-secret
  // signing it transparently falls back to the network check, so it is never less safe than before.
  // This is only the "door": API routes and every database query re-check the session (getUser / RLS).
  const { data } = await supabase.auth.getClaims();
  const user = data?.claims?.sub ? { id: data.claims.sub as string } : null;

  return { supabase, user, getResponse: () => response };
}
