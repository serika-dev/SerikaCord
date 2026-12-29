// Rules for the Toka part of the bot API: who may ask for access, what staff
// can decide, and which bot API request becomes which Toka request. Pure, so
// tests/toka-access.test.ts can check it without a database or network.

export type TokaStatus = 'pending' | 'approved' | 'rejected' | 'revoked';
export const TOKA_STATUSES: readonly TokaStatus[] = ['pending', 'approved', 'rejected', 'revoked'];
export const isTokaStatus = (v: unknown): v is TokaStatus => typeof v === 'string' && (TOKA_STATUSES as readonly string[]).includes(v);

export const TOKA_LIMITS = { purposeMin: 30, purposeMax: 1000, note: 500 } as const;
/** How long after a "no" the owner can ask again. */
export const TOKA_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

export interface TokaAccess {
  status: TokaStatus;
  purpose: string;
  /** Null when nobody asked: a verified app has access by itself. */
  requestedAt: Date | null;
  reviewedAt: Date | null;
  note: string | null;
  /** Staff took access away and didn't give it back. Being verified doesn't help then. */
  blocked: boolean;
  /** Has access because the app is verified, not because staff approved a request. */
  automatic: boolean;
}

/** What an app may do now: verified apps have access without asking, unless staff took it away. */
export function tokaAccessOf(stored: TokaAccess | null, verified: boolean): TokaAccess | null {
  if (!verified || stored?.blocked || stored?.status === 'approved') return stored;
  return { status: 'approved', purpose: stored?.purpose ?? '', requestedAt: stored?.requestedAt ?? null, reviewedAt: null, note: null, blocked: false, automatic: true };
}

export type Planned<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

const cleanText = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim().slice(0, max) : '');

/** When a refused owner can ask again, or null when they can now. */
export function askAgainAt(access: Pick<TokaAccess, 'status' | 'reviewedAt'> | null, now = Date.now()): Date | null {
  if (!access || (access.status !== 'rejected' && access.status !== 'revoked') || !access.reviewedAt) return null;
  const at = new Date(access.reviewedAt.getTime() + TOKA_COOLDOWN_MS);
  return at.getTime() > now ? at : null;
}

/** A request for access: only the owner, only with a bot, and not while one is open or approved. */
export function planTokaRequest(
  input: { isOwner: boolean; hasBot: boolean; current: TokaAccess | null; purpose: unknown },
  now = Date.now(),
): Planned<{ purpose: string }> {
  if (!input.isOwner) return { ok: false, status: 403, error: 'Only the owner can ask for Toka access' };
  if (!input.hasBot) return { ok: false, status: 400, error: 'Enable the bot before asking for Toka access' };
  if (input.current?.status === 'approved') return { ok: false, status: 409, error: 'This bot already has Toka access' };
  if (input.current?.status === 'pending') return { ok: false, status: 409, error: 'Your request is already waiting for review' };
  const again = askAgainAt(input.current, now);
  if (again) return { ok: false, status: 400, error: `You can ask again after ${again.toISOString().slice(0, 10)}` };
  const purpose = cleanText(input.purpose, TOKA_LIMITS.purposeMax);
  if (purpose.length < TOKA_LIMITS.purposeMin) return { ok: false, status: 400, error: `Tell us what the bot will do on Toka, in at least ${TOKA_LIMITS.purposeMin} characters` };
  return { ok: true, value: { purpose } };
}

export type TokaDecision = 'approve' | 'reject' | 'revoke';
export const isTokaDecision = (v: unknown): v is TokaDecision => v === 'approve' || v === 'reject' || v === 'revoke';

export function planTokaDecision(current: Pick<TokaAccess, 'status'> | null, action: TokaDecision, note: unknown): Planned<{ status: TokaStatus; note: string | null }> {
  if (!current) return { ok: false, status: 404, error: 'This app has not asked for Toka access' };
  const text = cleanText(note, TOKA_LIMITS.note);
  if (action === 'approve') {
    if (current.status === 'approved') return { ok: false, status: 409, error: 'Already approved' };
    return { ok: true, value: { status: 'approved', note: text || null } };
  }
  if (action === 'reject' && current.status !== 'pending') return { ok: false, status: 409, error: 'There is no request waiting' };
  if (action === 'revoke' && current.status !== 'approved') return { ok: false, status: 409, error: 'This app has no Toka access' };
  if (!text) return { ok: false, status: 400, error: 'A reason is required' };
  return { ok: true, value: { status: action === 'reject' ? 'rejected' : 'revoked', note: text } };
}

// ─── Bot API → Toka ──────────────────────────────────────────────────────────

const POST_ID = /^[0-9a-f]{24}$/;
const USERNAME = /^[A-Za-z0-9_.-]{1,40}$/;

export type TokaTarget = { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; query: string; body: 'none' | 'json' | 'profile' | 'file' };

const pick = (query: Record<string, string | undefined>, names: string[], extra: Record<string, string> = {}) => {
  const q = new URLSearchParams(extra);
  for (const n of names) if (typeof query[n] === 'string' && query[n]) q.set(n, query[n]!.slice(0, 200));
  const s = q.toString();
  return s ? `?${s}` : '';
};

/**
 * Where a request to /api/v10/toka/<path> goes on Toka, or null when there is
 * no such route. Replies have their own ids and live under /replies. Toka
 * checks again what bots may do.
 */
export function tokaTarget(method: string, path: string, query: Record<string, string | undefined> = {}): TokaTarget | null {
  const [a, b, c, ...rest] = path.split('/').filter(Boolean);
  if (rest.length) return null;
  const to = (m: TokaTarget['method'], p: string, body: TokaTarget['body'] = 'none', q = ''): TokaTarget => ({ method: m, path: p, query: q, body });
  const page = ['cursor', 'limit'];

  if (a === '@me' && !b) return method === 'GET' ? to('GET', '/api/bots/me') : method === 'PATCH' ? to('PATCH', '/api/profile/update', 'profile') : null;
  if (a === 'mentions' && !b) return method === 'GET' ? to('GET', '/api/notifications', 'none', pick(query, page)) : null;
  if (a === 'mentions' && b === 'read' && !c) return method === 'POST' ? to('PATCH', '/api/notifications') : null;
  if (a === 'trending' && !b) return method === 'GET' ? to('GET', '/api/trending') : null;
  if (a === 'search' && !b) return method === 'GET' ? to('GET', '/api/search', 'none', pick(query, ['q', 'type', 'limit'])) : null;
  if (a === 'gifs' && (b === 'trending' || b === 'search') && !c) return method === 'GET' ? to('GET', `/api/gifs/${b}`, 'none', pick(query, ['q', 'cursor'])) : null;
  if (a === 'media' && !b) return method === 'POST' ? to('POST', '/api/upload', 'file') : null;

  if (a === 'users' && b && USERNAME.test(b)) {
    if (method !== 'GET') return null;
    if (!c) return to('GET', `/api/users/${b}`);
    if (c === 'followers') return to('GET', `/api/bots/followers/${b}`, 'none', pick(query, page));
    const tab = { posts: 'tweets', replies: 'replies', media: 'media' }[c];
    return tab ? to('GET', `/api/users/${b}/${tab}`, 'none', pick(query, page)) : null;
  }

  if (a === 'posts' && !b) {
    // Several at once by id, or a feed: the newest, or in For you's order.
    if (method === 'GET' && query.ids) return to('GET', '/api/bots/posts', 'none', `?ids=${encodeURIComponent(query.ids.slice(0, 1300))}`);
    if (method === 'GET') return to('GET', '/api/tweets', 'none', pick(query, page, { feed: query.feed === 'for_you' ? 'all' : 'latest' }));
    return method === 'POST' ? to('POST', '/api/tweets', 'json') : null;
  }
  if ((a === 'posts' || a === 'replies') && b && POST_ID.test(b)) {
    const base = `/api/${a === 'posts' ? 'tweets' : 'replies'}/${b}`;
    if (!c) {
      if (method === 'GET') return to('GET', base);
      if (method === 'PATCH') return to('PUT', `${base}/edit`, 'json');
      return method === 'DELETE' ? to('DELETE', `${base}/delete`) : null;
    }
    if (c === 'replies') {
      if (method === 'GET') return to('GET', `${base}/replies`, 'none', pick(query, page));
      return method === 'POST' ? to('POST', `${base}/replies`, 'json') : null;
    }
    if (c === 'quotes' && a === 'posts') return method === 'POST' ? to('POST', `${base}/quote`, 'json') : null;
  }
  return null;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** A post as bots write it (snake_case, like the rest of the bot API) in Toka's fields. */
export function toTokaBody(body: unknown): Json {
  const b = isObject(body) ? body : {};
  const out: Json = { content: typeof b.content === 'string' ? b.content : '' };
  if (Array.isArray(b.media)) out.relatedMedia = b.media.filter((m) => typeof m === 'string').slice(0, 4);
  if (typeof b.gif_url === 'string') out.gifUrl = b.gif_url;
  if (isObject(b.poll)) {
    out.poll = { options: b.poll.options, ...(typeof b.poll.duration_hours === 'number' ? { durationMinutes: Math.round(b.poll.duration_hours * 60) } : {}) };
  }
  return out;
}

/** What a bot can change of its Toka profile. Its name and avatar are SerikaCord's. */
export function toTokaProfile(body: unknown): Json {
  const b = isObject(body) ? body : {};
  const out: Json = {};
  if (typeof b.bio === 'string') out.bio = b.bio;
  if (typeof b.banner === 'string' || b.banner === null) out.banner = b.banner;
  return out;
}

const NAMES: Record<string, string> = { tweet: 'post', reply: 'post', _id: 'id' };
const snake = (k: string) => NAMES[k] ?? k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
/** Older names Toka keeps for its own apps, and what means nothing to a bot. */
const DROP = new Set(['tweets', 'notifications', 'message', 'locked']);

/** Toka's answer in the bot API's style: `id`, snake_case, one name for each thing. */
export function fromToka(value: unknown, depth = 0): unknown {
  if (depth > 12) return null;
  if (Array.isArray(value)) return value.map((v) => fromToka(v, depth + 1));
  if (!isObject(value)) return value;
  const out: Json = {};
  for (const [k, v] of Object.entries(value)) {
    if (DROP.has(k) && !(k === 'locked' && v === true)) continue;
    out[k === 'kind' ? 'type' : snake(k)] = k === 'kind' && v === 'tweet' ? 'post' : fromToka(v, depth + 1);
  }
  return out;
}

/** Toka's error as a bot API error. */
export const TOKA_RETRY_SECONDS = 30;

export function tokaError(status: number, body: unknown): { status: number; body: { code: number; message: string; toka_code?: string; retry_after?: number } } {
  const b = isObject(body) ? body : {};
  const message = typeof b.error === 'string' ? b.error : 'Toka could not do that';
  const tokaCode = typeof b.code === 'string' ? { toka_code: b.code } : {};
  // Our own key was refused, or Toka broke: nothing the bot can fix.
  if (status === 401 || status >= 500) return { status: 503, body: { code: 0, message: 'Toka is unavailable right now. Try again later.' } };
  const code = status === 403 ? 50013 : status === 404 ? 10008 : status === 400 ? 50035 : 0;
  // Toka doesn't say how long; its limits count per minute or per hour.
  return { status, body: { code, message, ...tokaCode, ...(status === 429 ? { retry_after: TOKA_RETRY_SECONDS } : {}) } };
}
