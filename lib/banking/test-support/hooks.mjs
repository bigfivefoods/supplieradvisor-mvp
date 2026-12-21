// Redirect '@/lib/supabase/server-client' to the in-memory fake for tests.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@/lib/supabase/server-client' || specifier.endsWith('/lib/supabase/server-client')) {
    return { url: new URL('./fake-supabase.ts', import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
