/**
 * send-nudge contract tests.
 *
 * send-nudge performs a real-world side effect on ANOTHER user (an FCM/APNs
 * push) plus two DB mutations. These tests pin the wire contract of that
 * journey end-to-end and prove malformed input never reaches FCM or 500s.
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

const RECIPIENT = '22222222-2222-4222-8222-222222222222';

function baseEnv(backend: MockBackend): Record<string, string> {
  return {
    SUPABASE_URL: backend.supabaseUrl,
    SUPABASE_ANON_KEY: 'test-anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
    FCM_SERVER_KEY: 'test-fcm-key',
    FCM_PROJECT_ID: 'test-project',
  };
}

/** Benign routes so fuzz bodies can never mutate anything. */
function benignRoutes(backend: MockBackend) {
  backend.onRest('buddy_pairs', () => ({ rows: null }));
  backend.onRest('nudge_events', () => ({ rows: { id: 'nudge-1' } }));
  backend.onRest('device_tokens', () => ({ rows: [] }));
}

const VALID_BODY = { recipient_user_id: RECIPIENT, nudge_type: 'encouragement' };

Deno.test('send-nudge: OPTIONS → 204, non-POST → 405, missing JWT → 401', async () => {
  await withBackend('nudge-basics', async (backend) => {
    backend.applyEnv(baseEnv(backend));

    const options = await handler(new Request('https://edge.test/', { method: 'OPTIONS' }));
    if (options.status !== 204) throw new Error(`OPTIONS status=${options.status}`);

    const get = await handler(new Request('https://edge.test/', { method: 'GET' }));
    if (get.status !== 405) throw new Error(`GET status=${get.status}`);

    const noAuth = await handler(postRequest(VALID_BODY, null));
    if (noAuth.status !== 401) throw new Error(`no-auth status=${noAuth.status}`);

    const badJwt = await handler(postRequest(VALID_BODY, 'Bearer wrong'));
    if (badJwt.status !== 401) throw new Error(`bad-jwt status=${badJwt.status}`);
    if (backend.fcmCalls.length !== 0) throw new Error('FCM leaked');
  });
});

Deno.test('send-nudge: invalid JWT (401 from auth server) → 401, no push', async () => {
  await withBackend('nudge-auth401', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    // every token except backend.validToken is rejected by the harness auth
    const res = await handler(postRequest(VALID_BODY, 'Bearer rejected-token'));
    if (res.status !== 401) throw new Error(`status=${res.status}`);
    const body = JSON.parse(await res.text());
    if (body.error !== 'Unauthorized') throw new Error(`body=${JSON.stringify(body)}`);
    if (backend.fcmCalls.length !== 0) throw new Error('FCM leaked');
  });
});

Deno.test('send-nudge: validation errors → 400, no DB writes, no push', async () => {
  await withBackend('nudge-validate', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    const badBodies: object[] = [
      {},
      { recipient_user_id: RECIPIENT }, // missing nudge_type
      { recipient_user_id: RECIPIENT, nudge_type: 'spam' },
      { recipient_user_id: RECIPIENT, nudge_type: 7 },
      { recipient_user_id: '', nudge_type: 'check_in' },
    ];
    for (const body of badBodies) {
      const res = await handler(postRequest(body, `Bearer ${backend.validToken}`));
      const text = await res.text();
      if (res.status !== 400) throw new Error(`${JSON.stringify(body)} → ${res.status} ${text}`);
      if (typeof JSON.parse(text).error !== 'string') throw new Error('no error field');
    }
    if (backend.restCalls.length !== 0) throw new Error('DB call leaked past validation');
    if (backend.fcmCalls.length !== 0) throw new Error('FCM leaked');
  });
});

Deno.test('send-nudge: self-nudge → 400', async () => {
  await withBackend('nudge-self', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    const res = await handler(
      postRequest(
        { recipient_user_id: backend.user.id, nudge_type: 'check_in' },
        `Bearer ${backend.validToken}`,
      ),
    );
    if (res.status !== 400) throw new Error(`status=${res.status}`);
    if (backend.fcmCalls.length !== 0) throw new Error('FCM leaked');
  });
});

Deno.test('send-nudge: recipient is not a buddy → 403, no push', async () => {
  await withBackend('nudge-notbuddy', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    benignRoutes(backend); // buddy_pairs → null
    const res = await handler(postRequest(VALID_BODY, `Bearer ${backend.validToken}`));
    if (res.status !== 403) throw new Error(`status=${res.status}`);
    const body = JSON.parse(await res.text());
    if (body.error !== 'You can only nudge your buddies') throw new Error(`body=${body.error}`);
    if (backend.fcmCalls.length !== 0) throw new Error('FCM leaked');
    if (backend.restCalls.some((c) => c.method !== 'GET')) {
      throw new Error('must not write before the buddy check passes');
    }
  });
});

Deno.test('send-nudge E2E: buddy nudge → 201, nudge_event persisted, exactly one FCM push', async () => {
  await withBackend('nudge-e2e', async (backend) => {
    backend.applyEnv(baseEnv(backend));

    backend.onRest('buddy_pairs', (call) => {
      // The buddy filter must check BOTH directions of the pair.
      const or = call.search.get('or') ?? '';
      if (!or.includes(`user_a.eq.${backend.user.id}`) || !or.includes(`user_b.eq.${RECIPIENT}`)) {
        throw new Error(`or filter=${or}`);
      }
      return { rows: { id: 'pair-77' } };
    });
    backend.onRest('nudge_events', (call) => {
      if (call.method !== 'POST') return { error: { code: '405', message: 'wrong method' } };
      const insert = call.body as Record<string, unknown>;
      const expected = {
        sender_id: backend.user.id,
        recipient_id: RECIPIENT,
        nudge_type: 'encouragement',
        buddy_pair_id: 'pair-77',
      };
      for (const [k, v] of Object.entries(expected)) {
        if (insert[k] !== v) throw new Error(`insert.${k}=${insert[k]} expected=${v}`);
      }
      if (typeof insert.message !== 'string' || insert.message.length === 0) {
        throw new Error(`insert.message=${insert.message}`);
      }
      return { rows: { id: 'nudge-event-9' } };
    });
    backend.onRest('device_tokens', (call) => {
      const userFilter = call.search.get('user_id');
      if (userFilter !== `eq.${RECIPIENT}`) throw new Error(`device user filter=${userFilter}`);
      return { rows: [{ token: 'device-token-abc', platform: 'android' }] };
    });

    const res = await handler(postRequest(VALID_BODY, `Bearer ${backend.validToken}`));
    const text = await res.text();
    if (res.status !== 201) throw new Error(`status=${res.status} ${text}`);

    const body = JSON.parse(text);
    if (body.nudge_event_id !== 'nudge-event-9') throw new Error(`body=${text}`);
    if (body.delivered !== true) throw new Error(`delivered=${body.delivered}`);

    // Exactly one real-world side effect: one legacy FCM push with the
    // correct token, title/body and server key.
    if (backend.fcmCalls.length !== 1) throw new Error(`fcm calls=${backend.fcmCalls.length}`);
    const push = backend.fcmCalls[0];
    if (push.url !== 'https://fcm.googleapis.com/fcm/send') throw new Error(`url=${push.url}`);
    // Headers keys are lowercase (fetch Headers normalization).
    if (push.headers['authorization'] !== 'key=test-fcm-key') {
      throw new Error(`auth=${push.headers['authorization']}`);
    }
    const pushBody = push.body as {
      to: string;
      notification: { title: string; body: string };
      priority: string;
    };
    if (pushBody.to !== 'device-token-abc') throw new Error(`to=${pushBody.to}`);
    if (pushBody.notification.title !== 'Bilbo — Buddy Nudge') {
      throw new Error(`title=${pushBody.notification.title}`);
    }
    // No custom message ⇒ the default encouragement copy is used.
    if (!pushBody.notification.body.includes('cheering')) throw new Error(`body=${pushBody.notification.body}`);
    if (pushBody.priority !== 'high') throw new Error(`priority=${pushBody.priority}`);
  });
});

Deno.test('send-nudge: custom message reaches the push; FCM failure ⇒ delivered:false, still 201', async () => {
  await withBackend('nudge-fail', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    backend.onRest('buddy_pairs', () => ({ rows: { id: 'pair-1' } }));
    backend.onRest('nudge_events', () => ({ rows: { id: 'nudge-2' } }));
    backend.onRest('device_tokens', () => ({ rows: [{ token: 'tok', platform: 'android' }] }));
    backend.fcm = () => ({ status: 200, body: { success: 0 } }); // delivery fails

    const res = await handler(
      postRequest(
        { recipient_user_id: RECIPIENT, nudge_type: 'challenge', message: '  custom text  ' },
        `Bearer ${backend.validToken}`,
      ),
    );
    if (res.status !== 201) throw new Error(`status=${res.status}`);
    const body = JSON.parse(await res.text());
    if (body.delivered !== false) throw new Error(`delivered=${body.delivered}`);
    if (backend.fcmCalls.length !== 1) throw new Error('push must still be attempted once');
    // The custom message (trimmed) is what got sent, not the default copy.
    const push = backend.fcmCalls[0].body as { notification: { body: string } };
    if (push.notification.body !== 'custom text') throw new Error(`body=${push.notification.body}`);
  });
});

Deno.test('send-nudge: malformed bodies (fuzz) → defined 4xx, never 500, never a push', async () => {
  await withBackend('nudge-fuzz', async (backend) => {
    backend.applyEnv(baseEnv(backend));
    benignRoutes(backend);
    const rand = seededRandom(20260116);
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
    if (backend.fcmCalls.length !== 0) throw new Error('push leaked on malformed input');
  });
});
