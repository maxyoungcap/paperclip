/** Fixed-route foundation. NO network adapter/default transport is supplied here.
 * The injected fixture transport is an explicit trust boundary: these request
 * constraints are requirements for a future separately reviewed real adapter,
 * not proof that an arbitrary callback obeys them. Auth remains caller-owned.
 */
export interface ObserverScope { origin: string; companyId: string; sourceId: string }
export interface ObserverFixtureRequest {
  origin: string; path: string; method: 'GET' | 'POST'; body?: string;
  auth: unknown; redirect: 'error'; proxy: false; retries: 0;
  maxResponseBytes: 524288; timeoutMs: 5000; signal: AbortSignal;
}
export interface ObserverFixtureResponse { status: number; redirected: boolean; body: string }
export type ObserverFixtureTransport = (request: Readonly<ObserverFixtureRequest>) => Promise<ObserverFixtureResponse>;
export interface ObserverDeadlines { setDeadline(callback: () => void): () => void }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function fail(code: string): never { throw new Error(code); }
export function validateObserverOrigin(origin: string): string {
  // Validate raw spelling before WHATWG URL normalization (127.1, integer hosts,
  // default-port stripping and userinfo must never expand the approved authority).
  if (typeof origin !== 'string' || !/^https?:\/\/(127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}$/.test(origin)) fail('INVALID_ORIGIN');
  const port = Number(origin.slice(origin.lastIndexOf(':') + 1));
  if (port > 65535 || port === 80 || port === 443) fail('INVALID_ORIGIN');
  return origin;
}
export function createObserverClient(scope: ObserverScope, auth: unknown, transport: ObserverFixtureTransport,
  deadlines: ObserverDeadlines = { setDeadline(callback) { const timer = setTimeout(callback, 5000); return () => clearTimeout(timer); } }) {
  const origin = validateObserverOrigin(scope.origin);
  const { companyId, sourceId } = scope;
  if (!uuid.test(companyId) || !uuid.test(sourceId)) fail('INVALID_SCOPE');
  if (typeof transport !== 'function') fail('TRANSPORT_REQUIRED');
  const base = `/api/companies/${companyId}/org-observers/${sourceId}`;
  const used = new Set<string>(); let denied = false;
  async function request(operation: 'me' | 'status' | 'source' | 'post', body?: string): Promise<{ status: number; body: unknown }> {
    if (denied) fail('AUTH_REFUSED');
    if (used.has(operation)) fail(operation === 'post' ? 'POST_ALREADY_ATTEMPTED' : 'READ_ALREADY_ATTEMPTED');
    if (operation === 'post' && (typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > 262144)) fail('BODY_LIMIT');
    used.add(operation);
    const controller = new AbortController(); let cancel = () => {};
    const path = operation === 'me' ? '/api/cli-auth/me' : base + (operation === 'status' ? '/status' : operation === 'post' ? '/batches' : '');
    let response: ObserverFixtureResponse;
    try {
      const timeout = new Promise<never>((_, reject) => {
        cancel = deadlines.setDeadline(() => { controller.abort(); reject(Error('TRANSPORT_UNKNOWN')); });
      });
      response = await Promise.race([Promise.resolve().then(() => {
        if (controller.signal.aborted) fail('TRANSPORT_UNKNOWN');
        return transport(Object.freeze({
        origin, path, auth, method: operation === 'post' ? 'POST' : 'GET',
        ...(body === undefined ? {} : { body }), redirect: 'error', proxy: false, retries: 0,
        maxResponseBytes: 524288, timeoutMs: 5000, signal: controller.signal,
      })); }), timeout]);
    } catch { return fail('TRANSPORT_UNKNOWN'); }
    finally { cancel(); }
    if (!response || response.redirected !== false || response.status >= 300 && response.status < 400) fail('REDIRECT_REFUSED');
    if (response.status === 401 || response.status === 403) { denied = true; fail('AUTH_REFUSED'); }
    if ([400, 409, 413, 429, 503].includes(response.status)) fail(`HTTP_${response.status}`);
    if (!(operation === 'post' ? [200, 201] : [200]).includes(response.status)
      || typeof response.body !== 'string' || Buffer.byteLength(response.body, 'utf8') > 524288) fail('INVALID_RESPONSE');
    try {
      const parsed: unknown = JSON.parse(response.body);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('INVALID_RESPONSE');
      return { status: response.status, body: parsed };
    } catch { return fail('INVALID_RESPONSE'); }
  }
  // Source/me response AUTHORITY and DTO validation belong to their caller;
  // merely parsing a JSON object never grants permission or proves readback.
  return Object.freeze({ me: () => request('me'), status: () => request('status'),
    source: () => request('source'), post: (body: string) => request('post', body) });
}
