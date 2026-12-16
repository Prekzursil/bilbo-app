/**
 * accept-invite contract tests.
 *
 * accept-invite is the closest thing to a checkout in Bilbo: it consumes a
 * single-use, expiring invite code and creates a buddy_pair. These tests pin
 * the full decision table (400/401/404/409 paths), the mutation wire format
 * and the response schema, plus parser fuzzing.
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

const CREATOR = '33333333-3333-4333-8333-333333333333';

function baseEnv(backend: MockBackend): Record<string, string> {
  return {
    SUPABASE_URL: backend.supabaseUrl,
    SUPABASE_ANON_KEY: 'test-anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  };
}

interface InviteRow {
  id: string;
  code: string;
  created_by: string;
  expires_at: string;
  used: boolean;
}

function invite(overrides: Partial<InviteRow> = {}): InviteRow {
  return {
    id: 'invite-row-1',
    code: 'ABCD23',
    created_by: CREATOR,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    used: false,
    ...overrides,
  };
}

function lookupRoute(backend: MockBackend, row: InviteRow | null, expectedFilter?: string) {
  backend.onRest('invite_codes', (call) => {
    if (call.method === 'GET') {
      const expect = expectedFilter ?? (row ? `eq.${row.code}` : undefined);
      if (expect && call.search.get('code') !== expect) {
        throw new Error(`code filter=${call.search.get('code')} expected=${expect}`);
      }
      return { rows: row };
    }
    return { error: { code: '405', message: 'wrong method' } };
  });
}

Deno.test('accept-invite: OPTIONS → 204, GET → 405, missing JWT → 401', async () => {
  await withBackend('accept-basics', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    const options = await handler(new Request('https://edge.test/', { method: 'OPTIONS' }));
    if (options.status !== 204) throw new Error(`OPTIONS=${options.status}`);
    const get = await handler(new Request('https://edge.test/', { method: 'GET' }));
    if (get.status !== 405) throw new Error(`GET=${get.status}`);
    const res = await handler(postRequest({ code: 'ABCD23' }, null));
    if (res.status !== 401) throw new Error(`no-auth=${res.status}`);
  });
});

Deno.test('accept-invite: validation → 400 for missing/blank/non-string code, bad JSON, non-object JSON', async () => {
  await withBackend('accept-validate', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    const badBodies: (object | string)[] = [
      {},
      { code: '' },
      { code: '   ' },
      { code: 12345 },
      { code: ['ABCD23'] },
      { other: 'x' },
      'null', // parses to JSON null — regression case: must be 400, not a 500
      '["ABCD23"]',
      '"ABCD23"',
      '42',
    ];
    for (const body of badBodies) {
      const res = await handler(postRequest(body, `Bearer ${backend.validToken}`));
      const text = await res.text();
      if (res.status !== 400) throw new Error(`${JSON.stringify(body)} → ${res.status} ${text}`);
      if (typeof JSON.parse(text).error !== 'string') throw new Error('no error field');
    }
    if (backend.restCalls.length !== 0) throw new Error('DB leaked past validation');
  });
});

Deno.test('accept-invite: unknown code → 404; used code → 409; expired → 409; self-accept → 409', async () => {
  await withBackend('accept-cases', async (backend) => {
    backend.applyEnv(baseEnv(backend));

    lookupRoute(backend, null, 'eq.NOPE99');
    const notFound = await handler(postRequest({ code: 'NOPE99' }, `Bearer ${backend.validToken}`));
    if (notFound.status !== 404) throw new Error(`not-found=${notFound.status}`);

    backend.rest.get('invite_codes')?.pop();
    lookupRoute(backend, invite({ used: true }));
    const used = await handler(postRequest({ code: 'ABCD23' }, `Bearer ${backend.validToken}`));
    if (used.status !== 409) throw new Error(`used=${used.status}`);

    backend.rest.get('invite_codes')?.pop();
    lookupRoute(backend, invite({ expires_at: new Date(Date.now() - 1000).toISOString() }));
    const expired = await handler(postRequest({ code: 'ABCD23' }, `Bearer ${backend.validToken}`));
    if (expired.status !== 409) throw new Error(`expired=${expired.status}`);
    const expiredBody = JSON.parse(await expired.text());
    if (expiredBody.error !== 'Invite code has expired') throw new Error(`body=${expiredBody.error}`);

    backend.rest.get('invite_codes')?.pop();
    lookupRoute(backend, invite({ created_by: backend.user.id }));
    const self = await handler(postRequest({ code: 'ABCD23' }, `Bearer ${backend.validToken}`));
    if (self.status !== 409) throw new Error(`self=${self.status}`);

    // No buddy_pairs calls in any of those branches.
    if (backend.restCalls.some((c) => c.table === 'buddy_pairs')) {
      throw new Error('buddy_pairs touched on failure paths');
    }
  });
});

Deno.test('accept-invite E2E: valid code → buddy_pair created, code consumed, 200 schema', async () => {
  await withBackend('accept-e2e', async (backend) => {
    backend.applyEnv(baseEnv(backend));

    backend.onRest('invite_codes', (call) => {
      if (call.method === 'GET') {
        // Lookup is by the NORMALIZED (trimmed, uppercased) code.
        const filter = call.search.get('code');
        if (filter !== 'eq.ABCD23') throw new Error(`code filter=${filter}`);
        return { rows: invite() };
      }
      if (call.method === 'PATCH') {
        const idFilter = call.search.get('id');
        if (idFilter !== 'eq.invite-row-1') throw new Error(`patch id filter=${idFilter}`);
        const patch = call.body as Record<string, unknown>;
        if (patch.used !== true) throw new Error(`patch.used=${patch.used}`);
        if (patch.used_by !== backend.user.id) throw new Error(`patch.used_by=${patch.used_by}`);
        if (typeof patch.used_at !== 'string') throw new Error('patch.used_at missing');
        return { rows: null }; // 204-ish, plain update reads nothing back
      }
      return { error: { code: '405', message: 'wrong method' } };
    });

    backend.onRest('buddy_pairs', (call) => {
      if (call.method === 'GET') return { rows: null }; // no existing pair
      if (call.method !== 'POST') return { error: { code: '405', message: 'wrong method' } };
      const insert = call.body as Record<string, unknown>;
      // The creator is user_a, the accepter is user_b.
      if (insert.user_a !== CREATOR) throw new Error(`user_a=${insert.user_a}`);
      if (insert.user_b !== backend.user.id) throw new Error(`user_b=${insert.user_b}`);
      return { rows: { id: 'pair-42' } };
    });

    // Lowercase+padding input exercises normalization.
    const res = await handler(postRequest({ code: '  abcd23 ' }, `Bearer ${backend.validToken}`));
    const text = await res.text();
    if (res.status !== 200) throw new Error(`status=${res.status} ${text}`);

    const body = JSON.parse(text);
    if (body.buddy_pair_id !== 'pair-42') throw new Error(`body=${text}`);
    if (body.buddy_user_id !== CREATOR) throw new Error(`buddy_user_id=${body.buddy_user_id}`);

    // Wire order: lookup → existing-pair check → create → mark used.
    const order = backend.restCalls.map((c) => `${c.method} ${c.table}`).join(',');
    const expected = 'GET invite_codes,GET buddy_pairs,POST buddy_pairs,PATCH invite_codes';
    if (order !== expected) throw new Error(`order=${order}`);
  });
});

Deno.test('accept-invite: already buddies → 409, no second pair created', async () => {
  await withBackend('accept-dupe', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    lookupRoute(backend, invite());
    backend.onRest('buddy_pairs', (call) => {
      if (call.method === 'GET') return { rows: { id: 'existing' } };
      throw new Error(`POST buddy_pairs must not happen: ${call.method}`);
    });
    const res = await handler(postRequest({ code: 'ABCD23' }, `Bearer ${backend.validToken}`));
    if (res.status !== 409) throw new Error(`status=${res.status}`);
  });
});

Deno.test('accept-invite: malformed bodies (fuzz) → defined 4xx, never 500, no writes', async () => {
  await withBackend('accept-fuzz', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    // Any body that happens to parse into a plausible { code } still gets a
    // defined 404 (unknown code) — never a mutation, never a 500.
    backend.onRest('invite_codes', () => ({ rows: null }));
    backend.onRest('buddy_pairs', () => {
      throw new Error('fuzz must never reach buddy_pairs');
    });
    const rand = seededRandom(20260117);
    for (let i = 0; i < 250; i++) {
      const res = await handler(postRequest(malformedBody(rand), `Bearer ${backend.validToken}`));
      const text = await res.text();
      if (res.status >= 500) {
        throw new Error(`iteration ${i}: 5xx on malformed input: ${res.status} ${text.slice(0, 120)}`);
      }
      if (res.status >= 400 && typeof JSON.parse(text).error !== 'string') {
        throw new Error(`iteration ${i}: no error field`);
      }
    }
    if (backend.restCalls.some((c) => c.method !== 'GET')) {
      throw new Error('fuzz triggered a mutation');
    }
  });
});
