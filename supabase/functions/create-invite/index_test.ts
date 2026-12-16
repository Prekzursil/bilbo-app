/**
 * create-invite contract tests.
 *
 * create-invite mints single-use invite codes with a 24h expiry and a
 * collision-retry loop. Tests pin the response schema, the code alphabet
 * (no ambiguous I/O/0/1), the persisted row shape, the retry-on-23505
 * contract, and the error path.
 */
import {
  malformedBody,
  patchFetchOnce,
  postRequest,
  seededRandom,
  withBackend,
  type MockBackend,
} from '../_shared/test/harness.ts';

patchFetchOnce();
const { handler } = await import('./index.ts');

// The documented alphabet omits I, O, 0 and 1.
const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;

function baseEnv(backend: MockBackend): Record<string, string> {
  return {
    SUPABASE_URL: backend.supabaseUrl,
    SUPABASE_ANON_KEY: 'test-anon-key',
  };
}

Deno.test('create-invite: OPTIONS → 204, GET → 405, missing JWT → 401', async () => {
  await withBackend('create-basics', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    const options = await handler(new Request('https://edge.test/', { method: 'OPTIONS' }));
    if (options.status !== 204) throw new Error(`OPTIONS=${options.status}`);
    const get = await handler(new Request('https://edge.test/', { method: 'GET' }));
    if (get.status !== 405) throw new Error(`GET=${get.status}`);
    const res = await handler(postRequest(undefined, null));
    if (res.status !== 401) throw new Error(`no-auth=${res.status}`);
  });
});

Deno.test('create-invite E2E: 201, code from the unambiguous alphabet, ~24h expiry, row persisted', async () => {
  await withBackend('create-e2e', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    const before = Date.now();
    let inserted: Record<string, unknown> | undefined;
    backend.onRest('invite_codes', (call) => {
      if (call.method !== 'POST') return { error: { code: '405', message: 'wrong method' } };
      if (call.body === undefined) throw new Error('insert must send a JSON body');
      inserted = call.body as Record<string, unknown>;
      return { rows: null }; // plain insert, nothing read back
    });

    // Codes are random: exercise many draws of the generator.
    for (let i = 0; i < 25; i++) {
      const res = await handler(postRequest(undefined, `Bearer ${backend.validToken}`));
      const text = await res.text();
      if (res.status !== 201) throw new Error(`iteration ${i}: status=${res.status} ${text}`);

      const body = JSON.parse(text);
      if (!CODE_RE.test(body.code)) throw new Error(`iteration ${i}: code=${body.code}`);
      const expiresMs = Date.parse(body.expires_at);
      if (Number.isNaN(expiresMs)) throw new Error(`iteration ${i}: expires_at=${body.expires_at}`);
      const hours = (expiresMs - before) / 3_600_000;
      if (hours < 23.9 || hours > 24.1) throw new Error(`iteration ${i}: expiry hours=${hours}`);
    }

    // The persisted row mirrors the response.
    if (!inserted) throw new Error('no insert captured');
    if (inserted.created_by !== backend.user.id) throw new Error(`created_by=${inserted.created_by}`);
    if (inserted.used !== false) throw new Error(`used=${inserted.used}`);
    if (typeof inserted.expires_at !== 'string') throw new Error('expires_at missing');
  });
});

Deno.test('create-invite: unique-violation (23505) retries with a fresh code, still 201', async () => {
  await withBackend('create-retry', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    const codes: string[] = [];
    backend.onRest('invite_codes', (call) => {
      const row = call.body as { code: string };
      codes.push(row.code);
      if (codes.length === 1) {
        // First attempt collides (PostgREST unique-violation).
        return { status: 409, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
      }
      return { rows: null };
    });

    const res = await handler(postRequest(undefined, `Bearer ${backend.validToken}`));
    if (res.status !== 201) throw new Error(`status=${res.status} ${await res.text()}`);
    if (codes.length !== 2) throw new Error(`insert attempts=${codes.length}`);
    if (codes[0] === codes[1]) throw new Error('retry must use a fresh code');
    if (!CODE_RE.test(codes[1])) throw new Error(`retry code=${codes[1]}`);
  });
});

Deno.test('create-invite: non-collision insert failure → 500 (defined error JSON)', async () => {
  await withBackend('create-fail', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    backend.onRest('invite_codes', () => ({
      status: 500,
      error: { code: 'XX000', message: 'database is on fire' },
    }));
    const res = await handler(postRequest(undefined, `Bearer ${backend.validToken}`));
    if (res.status !== 500) throw new Error(`status=${res.status}`);
    const body = JSON.parse(await res.text());
    if (typeof body.error !== 'string') throw new Error(`body=${JSON.stringify(body)}`);
  });
});

Deno.test('create-invite: malformed bodies (fuzz) are ignored — 201 persists, code shape holds', async () => {
  await withBackend('create-fuzz', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    // create-invite reads no body: garbage must neither crash nor change the
    // outcome — each request still mints exactly one well-formed code.
    backend.onRest('invite_codes', () => ({ rows: null }));
    const rand = seededRandom(20260118);
    for (let i = 0; i < 100; i++) {
      const res = await handler(postRequest(malformedBody(rand), `Bearer ${backend.validToken}`));
      const text = await res.text();
      if (res.status !== 201) throw new Error(`iteration ${i}: status=${res.status} ${text.slice(0, 80)}`);
      if (!CODE_RE.test(JSON.parse(text).code)) throw new Error(`iteration ${i}: bad code`);
    }
  });
});
