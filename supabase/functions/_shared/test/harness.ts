/**
 * Test harness for Bilbo Edge Functions.
 *
 * Drives the REAL handlers over the REAL client libraries (supabase-js,
 * @anthropic-ai/sdk) by intercepting `globalThis.fetch` at the wire boundary:
 * the exact request paths, query params, Prefer/Authorization headers and
 * JSON payloads the clients produce are asserted by the tests, and canned
 * PostgREST/Auth/FCM/Anthropic responses are served back.
 *
 * IMPORTANT: client SDKs may capture `globalThis.fetch` at import time, so
 * every test file MUST call [patchFetchOnce] BEFORE dynamically importing the
 * module under test. The installed dispatcher then routes every request to
 * the currently active [MockBackend]. Nothing can reach the real network: an
 * unroutable request throws, so a harness bug can never silently pass a test.
 */

export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

export interface RestCall {
  table: string;
  method: string;
  search: URLSearchParams;
  prefer: string[];
  accept: string;
  body: unknown;
}

export type RestResponder = (call: RestCall) => RestResult;

export interface RestResult {
  /** HTTP status for the PostgREST response. */
  status?: number;
  /** Row(s) returned for selects/inserts (single object or array). */
  rows?: unknown;
  /** PostgREST-style error body: { code, message, details, hint }. */
  error?: { code: string; message: string; details?: string; hint?: string };
}

export type ExternalResponder = (call: RecordedCall) => { status: number; body: unknown };

export interface MockBackend {
  /** Unique fake Supabase origin for this backend (set it as SUPABASE_URL). */
  supabaseUrl: string;
  /** Auth token that /auth/v1/user accepts; any other value gets 401. */
  validToken: string;
  /** The user /auth/v1/user returns for `validToken`. */
  user: { id: string; email?: string };
  /** Route table: table name → queue of responders (last one persists). */
  rest: Map<string, RestResponder[]>;
  /** All recorded Supabase REST calls, in order. */
  restCalls: RestCall[];
  /** All recorded auth calls, in order. */
  authCalls: RecordedCall[];
  /** Responder for api.anthropic.com (default: valid haiku-style reply). */
  anthropic: ExternalResponder;
  anthropicCalls: RecordedCall[];
  /** Responder for fcm.googleapis.com (default: legacy + v1 success). */
  fcm: ExternalResponder;
  fcmCalls: RecordedCall[];
  /** Queue one responder for a table. */
  onRest(table: string, responder: RestResponder): void;
  /** Set many env vars at once for the current test. */
  applyEnv(vars: Record<string, string>): void;
  /** Pop this backend off the active stack. */
  restore(): void;
}

const REST_OK_STATUS = 200;

// ── Dispatcher stack ─────────────────────────────────────────────────────────

const backendStack: MockBackend[] = [];
let dispatcherInstalled = false;

/**
 * Installs the fetch dispatcher. MUST be called at test-file top level,
 * before `await import('./index.ts')`, because client SDKs may snapshot
 * `globalThis.fetch` at import time.
 */
export function patchFetchOnce(): void {
  if (dispatcherInstalled) return;
  dispatcherInstalled = true;
  globalThis.fetch = (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const backend = backendStack[backendStack.length - 1];
    if (!backend) {
      return Promise.reject(new Error('harness: fetch called outside an active MockBackend'));
    }
    return dispatch(backend, input, init);
  };
}

async function dispatch(
  backend: MockBackend,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = typeof input === 'string'
    ? input
    : input instanceof URL
    ? input.href
    : input.url;
  const method = (init?.method ??
    (typeof input !== 'string' && !(input instanceof URL) ? input.method : 'GET')).toUpperCase();
  const rawHeaders = init?.headers ??
    (typeof input !== 'string' && !(input instanceof URL) ? input.headers : undefined);
  const headers = new Headers(rawHeaders ?? []);
  let body: unknown = init?.body;
  if (body === undefined && typeof input !== 'string' && !(input instanceof URL)) {
    body = await input.clone().text();
  }
  if (typeof body === 'string' && body.length > 0) {
    try {
      body = JSON.parse(body);
    } catch {
      // keep raw string bodies as-is
    }
  }
  const recorded: RecordedCall = { url, method, headers: recordHeaders(headers), body };

  // ── Fake Anthropic API ────────────────────────────────────────────────
  if (url.startsWith('https://api.anthropic.com/')) {
    backend.anthropicCalls.push(recorded);
    const res = backend.anthropic(recorded);
    return jsonResp(res.status, res.body);
  }

  // ── Fake FCM (legacy + HTTP v1) ───────────────────────────────────────
  if (url.startsWith('https://fcm.googleapis.com/')) {
    backend.fcmCalls.push(recorded);
    const res = backend.fcm(recorded);
    return jsonResp(res.status, res.body);
  }

  // ── Fake Supabase ─────────────────────────────────────────────────────
  if (url.startsWith(backend.supabaseUrl)) {
    const target = new URL(url);

    if (target.pathname === '/auth/v1/user' && method === 'GET') {
      backend.authCalls.push(recorded);
      const auth = headers.get('Authorization') ?? '';
      if (auth === `Bearer ${backend.validToken}`) {
        return jsonResp(REST_OK_STATUS, backend.user);
      }
      return jsonResp(401, { code: 401, msg: 'Invalid API key', message: 'Invalid API key' });
    }

    const rest = target.pathname.match(/^\/rest\/v1\/([A-Za-z0-9_]+)$/);
    if (rest) {
      const table = rest[1];
      const call: RestCall = {
        table,
        method,
        search: target.searchParams,
        prefer: (headers.get('Prefer') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
        accept: headers.get('Accept') ?? '',
        body: recorded.body,
      };
      backend.restCalls.push(call);
      const queue = backend.rest.get(table);
      const responder = queue && queue.length > 1 ? queue.shift() : queue?.[0];
      if (!responder) {
        throw new Error(`harness: unexpected REST call to table '${table}' (${method})`);
      }
      const result = responder(call);
      if (result.error) {
        return jsonResp(result.status ?? 400, result.error);
      }
      const wantsObject = call.accept.includes('vnd.pgrst.object');
      if (result.rows === undefined || result.rows === null) {
        // Zero rows: object-accept clients (single/maybeSingle) get JSON null;
        // array-accept clients (plain select) get an empty 204.
        return wantsObject ? jsonResp(REST_OK_STATUS, null) : new Response(null, { status: 204 });
      }
      return jsonResp(result.status ?? REST_OK_STATUS, result.rows);
    }

    throw new Error(`harness: unexpected Supabase path ${method} ${url}`);
  }

  throw new Error(`harness: request escaped to real network: ${method} ${url}`);
}

function recordHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((v, k) => out[k] = v);
  return out;
}

function jsonResp(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// ── Backend lifecycle ────────────────────────────────────────────────────────

function newBackend(name: string): MockBackend {
  const backend: MockBackend = {
    supabaseUrl: `https://mock-supabase-${name}.test`,
    validToken: `valid-jwt-for-${name}`,
    user: { id: '11111111-1111-4111-8111-111111111111', email: 'tester@example.test' },
    rest: new Map(),
    restCalls: [],
    authCalls: [],
    anthropic: (_call) => ({
      status: 200,
      body: {
        id: 'msg_mock',
        content: [{
          type: 'text',
          text: 'Here is your insight: {"summary":"Solid focus today.","suggestions":["a","b","c"],"highlights":["x","y"]}',
        }],
      },
    }),
    anthropicCalls: [],
    fcm: (call) =>
      call.url.includes('/v1/') ? { status: 200, body: {} } : { status: 200, body: { success: 1 } },
    fcmCalls: [],
    onRest(table, responder) {
      const q = this.rest.get(table) ?? [];
      q.push(responder);
      this.rest.set(table, q);
    },
    applyEnv(vars) {
      for (const [k, v] of Object.entries(vars)) Deno.env.set(k, v);
    },
    restore: () => {
      const idx = backendStack.lastIndexOf(backend);
      if (idx !== -1) backendStack.splice(idx, 1);
    },
  };
  return backend;
}

/** Runs [fn] with a fresh backend active on the dispatch stack. */
export async function withBackend(
  name: string,
  fn: (backend: MockBackend) => Promise<void>,
): Promise<void> {
  patchFetchOnce();
  const backend = newBackend(name);
  backendStack.push(backend);
  try {
    await fn(backend);
  } finally {
    backend.restore();
  }
}

// ── Fuzz helpers ─────────────────────────────────────────────────────────────

/** Deterministic seeded PRNG (mulberry32) for the fuzz corpus. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Generates one malformed/adversarial HTTP body from [rand]. */
export function malformedBody(rand: () => number): Uint8Array | string {
  const kind = Math.floor(rand() * 8);
  switch (kind) {
    case 0: // invalid UTF-8 bytes
      return new Uint8Array(16).map(() => Math.floor(rand() * 256));
    case 1: // random bytes biased to ASCII garbage
      return new TextEncoder().encode(
        Array.from({ length: 24 }, () => String.fromCharCode(33 + Math.floor(rand() * 90))).join(''),
      );
    case 2: // truncated JSON
      return '{"recipient_user_id":"abc-123","nudge_type":"encourag';
    case 3: // wrong shape: top-level array
      return '["generate_insight","2026-01-01"]';
    case 4: // wrong shape: top-level scalar
      return String(rand() < 0.5 ? 42 : 'null');
    case 5: // wrong field types
      return '{"recipient_user_id":123,"nudge_type":true,"message":[1,2,3]}';
    case 6: { // deeply nested JSON
      let s = '';
      for (let i = 0; i < 64; i++) s += '[';
      for (let i = 0; i < 64; i++) s += ']';
      return s;
    }
    default: { // oversized junk string field
      const junk = 'x'.repeat(1 + Math.floor(rand() * 4096));
      return `{"code":"${junk}","recipient_user_id":"${junk}"}`;
    }
  }
}

/** Builds a POST Request against a handler the way a client would. */
export function postRequest(
  body: Uint8Array | string | object | undefined,
  auth: string | null,
  url = 'https://edge.test/functions/v1/test',
): Request {
  const headers = new Headers();
  if (auth !== null) headers.set('Authorization', auth);
  const init: RequestInit = { method: 'POST', headers };
  if (body !== undefined) {
    init.body = typeof body === 'string' || body instanceof Uint8Array
      ? body as BodyInit
      : JSON.stringify(body);
  }
  return new Request(url, init);
}
