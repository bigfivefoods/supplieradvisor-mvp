// Preload (node --require) that swaps '@/lib/supabase/server-client' for the
// in-memory fake used by bank-match regression tests. Test-only.
const Module = require('node:module');
const path = require('node:path');
const fake = path.resolve(__dirname, 'fake-supabase.ts');
const orig = Module._load;
Module._load = function (request, parent, isMain) {
  if (
    request === '@/lib/supabase/server-client' ||
    /(^|\/)lib\/supabase\/server-client(\.ts)?$/.test(request)
  ) {
    return orig.call(this, fake, parent, isMain);
  }
  return orig.call(this, request, parent, isMain);
};
