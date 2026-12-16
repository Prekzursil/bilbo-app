/**
 * ai-relay contract tests.
 *
 * ai-relay is the money path: every `generate_insight` call spends real
 * Anthropic credits. These tests pin the wire contract end-to-end —
 * auth → validation → exactly-one paid call → DB persistence → response
 * schema — and prove malformed input can never reach Anthropic or 500.
 */
import {
  malformedBody,
  patchFetchOnce,
  postRequest,
  seededRandom,
  withBackend,
  type MockBackend,
} from '../_shared/test/harness.ts';

// ai-relay builds its Anthropic client at import time and SDKs may snapshot
// globalThis.fetch on init — so neutralize real credentials and install the
// dispatcher BEFORE importing the module under test. After this, no request
// can reach the real network (see harness).
Deno.env.set('ANTHROPIC_API_KEY', 'test-anthropic-key');
patchFetchOnce();
const { handler } = await import('./index.ts');

const ENV = {
  SUPABASE_ANON_KEY: 'test-anon-key',
  ANTHROPIC_API_KEY: 'test-anthropic-key',
};

function baseEnv(backend: MockBackend): Record<string, string> {
  return { ...ENV, SUPABASE_URL: backend.supabaseUrl };
}

const VALID_BODY = { action: 'generate_insight' as const, date: '2026-01-15' };

Deno.test('ai-relay: OPTIONS preflight returns 2xx', async () => {
  await withBackend('airelay-options', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    const res = await handler(new Request('https://edge.test/functions/v1/ai-relay', { method: 'OPTIONS' }));
    if (res.status < 200 || res.status >= 300) throw new Error(`status=${res.status}`);
  });
});

Deno.test('ai-relay: missing/invalid JWT → 401 JSON, no paid call', async () => {
  await withBackend('airelay-401', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    for (const auth of [null, 'Bearer not-the-token']) {
      const res = await handler(postRequest(VALID_BODY, auth));
      if (res.status !== 401) throw new Error(`status=${res.status}`);
      const body = JSON.parse(await res.text());
      if (body.error !== 'Unauthorized') throw new Error(`body=${JSON.stringify(body)}`);
    }
    if (backend.anthropicCalls.length !== 0) throw new Error('paid call leaked');
  });
});

Deno.test('ai-relay: malformed bodies → 400 JSON, never 500, never a paid call', async () => {
  await withBackend('airelay-fuzz', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    const rand = seededRandom(20260115);
    for (let i = 0; i < 250; i++) {
      const res = await handler(postRequest(malformedBody(rand), `Bearer ${backend.validToken}`));
      const text = await res.text();
      if (res.status >= 500) {
        throw new Error(`iteration ${i}: 5xx on malformed input: status=${res.status} ${text.slice(0, 120)}`);
      }
      if (res.status >= 400 && typeof JSON.parse(text).error !== 'string') {
        throw new Error(`iteration ${i}: no error field`);
      }
    }
    if (backend.anthropicCalls.length !== 0) throw new Error('paid call leaked on malformed input');
  });
});

Deno.test('ai-relay: unknown action → 400, missing/invalid date → 400', async () => {
  await withBackend('airelay-validate', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    const badBodies: object[] = [
      {},
      { action: 'delete_everything' },
      { action: 'generate_insight' },
      { action: 'generate_insight', date: '15-01-2026' },
      { action: 'generate_insight', date: "2026-01-15'; DROP TABLE users;--" },
      { action: 'generate_insight', date: 20260115 },
      { action: 'generate_insight', date: '' },
      { action: 12345, date: '2026-01-15' },
    ];
    for (const body of badBodies) {
      const res = await handler(postRequest(body, `Bearer ${backend.validToken}`));
      const text = await res.text();
      if (res.status !== 400) throw new Error(`body=${JSON.stringify(body)} → status=${res.status} ${text}`);
      if (typeof JSON.parse(text).error !== 'string') throw new Error('no error field');
    }
    if (backend.anthropicCalls.length !== 0) throw new Error('paid call leaked');
  });
});

Deno.test('ai-relay E2E (money path): valid request → one Anthropic call, insight persisted, 200 schema', async () => {
  await withBackend('airelay-e2e', async (backend) => {
    backend.applyEnv(baseEnv(backend));

    backend.onRest('app_usage_entries', (call) => {
      if (call.method !== 'GET') return { error: { code: '405', message: 'wrong method' } };
      // Assert the real PostgREST wire query the client produced
      // (filters are encoded as key=op.value pairs).
      const userFilter = call.search.get('user_id');
      const startTimes = call.search.getAll('start_time');
      if (userFilter !== `eq.${backend.user.id}`) throw new Error(`user_id filter=${userFilter}`);
      if (!startTimes.includes('gte.2026-01-15T00:00:00Z')) {
        throw new Error(`start_time filters=${JSON.stringify(startTimes)}`);
      }
      if (!startTimes.includes('lt.2026-01-15T23:59:59Z')) {
        throw new Error(`start_time filters=${JSON.stringify(startTimes)}`);
      }
      return {
        rows: [
          { app_name: 'Scrollr', duration_ms: 3_700_000 }, // 62 min rounded
          { app_name: 'Podcasts', duration_ms: 1_800_000 }, // 30 min
          { app_name: 'News', duration_ms: 599_999 }, // 10 min (rounds)
        ],
      };
    });

    let upsertedRow: Record<string, unknown> | undefined;
    backend.onRest('daily_insights', (call) => {
      if (call.method !== 'POST') return { error: { code: '405', message: 'wrong method' } };
      if (!call.prefer.some((p) => p.includes('resolution=merge-duplicates'))) {
        throw new Error(`upsert Prefer=${JSON.stringify(call.prefer)}`);
      }
      upsertedRow = call.body as Record<string, unknown>;
      return { rows: { id: 'insight-row-id', ...upsertedRow } };
    });

    const res = await handler(postRequest(VALID_BODY, `Bearer ${backend.validToken}`));
    const text = await res.text();
    if (res.status !== 200) throw new Error(`status=${res.status} ${text}`);

    // Exactly one paid call — the core money-path guarantee.
    if (backend.anthropicCalls.length !== 1) {
      throw new Error(`anthropic calls=${backend.anthropicCalls.length}`);
    }
    const paid = backend.anthropicCalls[0];
    if (!paid.url.includes('/v1/messages')) throw new Error(`url=${paid.url}`);
    const paidBody = paid.body as { model: string; max_tokens: number; messages: { content: string }[] };
    if (paidBody.model !== 'claude-3-5-haiku-20241022') throw new Error(`model=${paidBody.model}`);
    if (paidBody.max_tokens !== 512) throw new Error(`max_tokens=${paidBody.max_tokens}`);
    if (!paidBody.messages[0].content.includes('Total screen time: 102 minutes')) {
      throw new Error(`prompt=${paidBody.messages[0].content}`);
    }
    if (!paidBody.messages[0].content.includes('Scrollr')) throw new Error('top apps missing from prompt');

    // The persisted insight matches the schema and the computed aggregates.
    if (!upsertedRow) throw new Error('no upsert captured');
    const expected = {
      user_id: backend.user.id,
      date: '2026-01-15',
      total_screen_time_minutes: 102, // 62 + 30 + 10
      tier: 3,
    };
    for (const [k, v] of Object.entries(expected)) {
      if (upsertedRow[k] !== v) throw new Error(`upsert.${k}=${upsertedRow[k]} expected=${v}`);
    }
    const topApps = upsertedRow.top_apps as { name: string; minutes: number }[];
    if (topApps.length !== 3 || topApps[0].name !== 'Scrollr' || topApps[0].minutes !== 62) {
      throw new Error(`top_apps=${JSON.stringify(topApps)}`);
    }
    if (upsertedRow.summary !== 'Solid focus today.') throw new Error(`summary=${upsertedRow.summary}`);

    // Response schema: the persisted row echoed back as JSON.
    const body = JSON.parse(text);
    if (body.id !== 'insight-row-id' || body.date !== '2026-01-15' || body.tier !== 3) {
      throw new Error(`response=${text}`);
    }
  });
});

Deno.test('ai-relay: garbage Anthropic reply (no JSON) → defined 500 JSON, still exactly one paid call', async () => {
  await withBackend('airelay-garbage', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    backend.anthropic = () => ({
      status: 200,
      body: { id: 'msg', content: [{ type: 'text', text: 'no structured data here' }] },
    });
    backend.onRest('app_usage_entries', () => ({ rows: [] }));

    const res = await handler(postRequest(VALID_BODY, `Bearer ${backend.validToken}`));
    if (res.status !== 500) throw new Error(`status=${res.status}`);
    const body = JSON.parse(await res.text());
    if (typeof body.error !== 'string') throw new Error(`body=${JSON.stringify(body)}`);
    if (backend.anthropicCalls.length !== 1) throw new Error('must be exactly one paid call');
  });
});
