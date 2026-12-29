import { describe, expect, test } from 'bun:test';
import { routeDecision } from '../src/lib/gateway/routing';
import { ALL_INTENTS, parseIdentify } from '../src/lib/gateway/session';
import { readTokaEvents, TOKA_EVENTS } from '../src/lib/toka/events';
import { askAgainAt, fromToka, planTokaDecision, planTokaRequest, TOKA_COOLDOWN_MS, tokaError, tokaTarget, toTokaBody, toTokaProfile, tokaAccessOf, type TokaAccess } from '../src/lib/toka/access';

const NOW = Date.UTC(2026, 11, 29);
const access = (status: TokaAccess['status'], reviewedAt: Date | null = null): TokaAccess => ({ status, purpose: 'x', requestedAt: new Date(NOW), reviewedAt, note: null, blocked: status === 'revoked', automatic: false });
const purpose = 'Posts the weather for Amsterdam every morning at eight.';
const id = 'a'.repeat(24);

describe('asking for access', () => {
  const ask = (o: Partial<Parameters<typeof planTokaRequest>[0]> = {}) => planTokaRequest({ isOwner: true, hasBot: true, current: null, purpose, ...o }, NOW);
  test('the owner of a bot can ask', () => expect(ask()).toEqual({ ok: true, value: { purpose } }));
  test('nobody else, not without a bot, not without saying why', () => {
    expect(ask({ isOwner: false })).toMatchObject({ ok: false, status: 403 });
    expect(ask({ hasBot: false })).toMatchObject({ ok: false, status: 400 });
    expect(ask({ purpose: '  posts  ' })).toMatchObject({ ok: false, status: 400 });
    expect(ask({ purpose: { evil: true } })).toMatchObject({ ok: false, status: 400 });
  });
  test('not twice', () => {
    expect(ask({ current: access('pending') })).toMatchObject({ ok: false, status: 409 });
    expect(ask({ current: access('approved') })).toMatchObject({ ok: false, status: 409 });
  });
  test('a week after a no', () => {
    const no = access('rejected', new Date(NOW - 1000));
    expect(ask({ current: no })).toMatchObject({ ok: false, status: 400 });
    expect(askAgainAt(no, NOW)?.getTime()).toBe(NOW - 1000 + TOKA_COOLDOWN_MS);
    expect(ask({ current: access('revoked', new Date(NOW - TOKA_COOLDOWN_MS)) }).ok).toBe(true);
  });
});

describe('deciding', () => {
  test('staff can approve, reject and revoke', () => {
    expect(planTokaDecision(access('pending'), 'approve', '')).toEqual({ ok: true, value: { status: 'approved', note: null } });
    expect(planTokaDecision(access('pending'), 'reject', 'spam')).toEqual({ ok: true, value: { status: 'rejected', note: 'spam' } });
    expect(planTokaDecision(access('approved'), 'revoke', 'spam')).toEqual({ ok: true, value: { status: 'revoked', note: 'spam' } });
    expect(planTokaDecision(access('revoked'), 'approve', '').ok).toBe(true);
  });
  test('only what makes sense, with a reason for a no', () => {
    expect(planTokaDecision(null, 'approve', '')).toMatchObject({ status: 404 });
    expect(planTokaDecision(access('pending'), 'reject', ' ')).toMatchObject({ status: 400 });
    expect(planTokaDecision(access('approved'), 'reject', 'x')).toMatchObject({ status: 409 });
    expect(planTokaDecision(access('pending'), 'revoke', 'x')).toMatchObject({ status: 409 });
  });
});

describe('verified apps', () => {
  test('have access without asking, also when a request is open or was refused', () => {
    for (const stored of [null, access('pending'), access('rejected')]) expect(tokaAccessOf(stored, true)).toMatchObject({ status: 'approved', automatic: true });
    expect(planTokaRequest({ isOwner: true, hasBot: true, current: tokaAccessOf(null, true), purpose }, NOW)).toMatchObject({ ok: false, status: 409 });
  });
  test('others still have to ask', () => {
    expect(tokaAccessOf(null, false)).toBeNull();
    expect(tokaAccessOf(access('pending'), false)).toMatchObject({ status: 'pending', automatic: false });
  });
  test('staff can take it away, and asking again doesn’t bring it back by itself', () => {
    expect(planTokaDecision(tokaAccessOf(null, true), 'revoke', 'spam')).toMatchObject({ ok: true, value: { status: 'revoked' } });
    expect(tokaAccessOf(access('revoked'), true)?.status).toBe('revoked');
    expect(tokaAccessOf({ ...access('pending'), blocked: true }, true)?.status).toBe('pending');
  });
  test('an approval outlives the verification', () => expect(tokaAccessOf(access('approved'), false)).toMatchObject({ status: 'approved', automatic: false }));
});

describe('routes', () => {
  const at = (m: string, p: string, q = {}) => { const t = tokaTarget(m, p, q); return t && `${t.method} ${t.path}${t.query}`; };
  test('each goes to its place on Toka', () => {
    expect(at('POST', 'posts')).toBe('POST /api/tweets');
    expect(at('GET', 'posts', { cursor: '1_a', limit: '5', evil: 'x' })).toBe('GET /api/tweets?feed=latest&cursor=1_a&limit=5');
    expect(at('PATCH', `posts/${id}`)).toBe(`PUT /api/tweets/${id}/edit`);
    expect(at('DELETE', `replies/${id}`)).toBe(`DELETE /api/replies/${id}/delete`);
    expect(at('POST', `replies/${id}/replies`)).toBe(`POST /api/replies/${id}/replies`);
    expect(at('POST', `posts/${id}/quotes`)).toBe(`POST /api/tweets/${id}/quote`);
    expect(at('GET', 'users/mika/posts')).toBe('GET /api/users/mika/tweets');
    expect(at('POST', 'mentions/read')).toBe('PATCH /api/notifications');
    expect(at('GET', '@me')).toBe('GET /api/bots/me');
    expect(at('PATCH', '@me')).toBe('PATCH /api/profile/update');
    expect(at('GET', 'posts', { ids: 'a,b&x=1' })).toBe('GET /api/bots/posts?ids=a%2Cb%26x%3D1');
    expect(at('GET', 'posts', { feed: 'for_you' })).toBe('GET /api/tweets?feed=all');
    expect(at('GET', 'users/bot/followers', { cursor: '50' })).toBe('GET /api/bots/followers/bot?cursor=50');
    expect(at('GET', 'gifs/search', { q: 'cat' })).toBe('GET /api/gifs/search?q=cat');
  });
  test('and nothing else gets through', () => {
    for (const [m, p] of [['POST', `posts/${id}/like`], ['POST', 'users/mika'], ['GET', 'admin/users'], ['GET', 'users/..%2Fadmin'], ['GET', 'users/../admin'], ['GET', 'posts/../../admin'], ['DELETE', 'posts'], ['POST', `replies/${id}/quotes`], ['GET', `posts/${id}/replies/more`], ['GET', '']] as const) {
      expect(at(m, p)).toBeNull();
    }
  });
});

describe('events', () => {
  const session = (intents: number, botId = 'bot-1') => ({ botId, intents, guildIds: new Set<string>(), dmChannelIds: new Set<string>() });
  const A = 1 << 26, P = 1 << 27;
  test('only known events, and what is about one bot only with that bot', () => {
    const post = { post: { _id: '1', kind: 'tweet' } };
    expect(readTokaEvents({ events: [{ t: 'TOKA_MENTION_CREATE', to: 'BOT-1', d: post }, { t: 'TOKA_MENTION_CREATE', d: post }, { t: 'TOKA_POST_CREATE', d: post }, { t: 'MESSAGE_CREATE', to: 'bot-1', d: post }, { t: 'toString', d: post }, { t: 'TOKA_POST_CREATE' }, null] }))
      .toEqual([{ t: 'TOKA_MENTION_CREATE', intent: A, to: 'bot-1', d: { post: { id: '1', type: 'post' } } }, { t: 'TOKA_POST_CREATE', intent: P, to: null, d: { post: { id: '1', type: 'post' } } }]);
    expect(readTokaEvents(null)).toEqual([]);
    expect(readTokaEvents({ events: Array(500).fill({ t: 'TOKA_POST_DELETE', d: { id: '1' } }) }).length).toBe(100);
  });
  test('reach bots that are approved and asked', () => {
    const d = { t: 'TOKA_POST_CREATE', guildId: null, intent: P, audience: ['bot-1'], d: {} };
    expect(routeDecision(session(P), d).deliver).toBe(true);
    expect(routeDecision(session(A), d).deliver).toBe(false);
    expect(routeDecision(session(P, 'bot-2'), d).deliver).toBe(false);
    // Without an audience, or for any other event without a channel, nobody.
    expect(routeDecision(session(P), { ...d, audience: undefined }).deliver).toBe(false);
    expect(routeDecision(session(P), { ...d, t: 'MESSAGE_CREATE' }).deliver).toBe(false);
  });
  test('the intents can be asked for, and nothing beyond them', () => {
    for (const i of Object.values(TOKA_EVENTS)) expect(i & ALL_INTENTS).toBe(i);
    expect(parseIdentify({ token: 'x', intents: A | P }).ok).toBe(true);
    expect(parseIdentify({ token: 'x', intents: 1 << 28 }).ok).toBe(false);
  });
});

describe('what goes in and out', () => {
  test('a profile: only what is the bot’s to change here', () => {
    expect(toTokaProfile({ bio: 'hi', banner: null, name: 'Serika', avatar: 'x', isVerified: true })).toEqual({ bio: 'hi', banner: null });
  });
  test('a post, in Toka’s words, and nothing extra', () => {
    expect(toTokaBody({ content: 'hi', media: ['a', 1], gif_url: 'g', poll: { options: ['a', 'b'], duration_hours: 24 }, sensitive: true, userId: 'x' }))
      .toEqual({ content: 'hi', relatedMedia: ['a'], gifUrl: 'g', poll: { options: ['a', 'b'], durationMinutes: 1440 } });
    expect(toTokaBody(null)).toEqual({ content: '' });
  });
  test('an answer in the bot API’s style', () => {
    expect(fromToka({ items: [{ _id: '1', kind: 'tweet', createdAt: 'd', user: { _id: '2', isBot: true } }], tweets: [], nextCursor: null }))
      .toEqual({ items: [{ id: '1', type: 'post', created_at: 'd', user: { id: '2', is_bot: true } }], next_cursor: null });
    expect(fromToka({ message: 'Posted', tweet: { _id: '1' } })).toEqual({ post: { id: '1' } });
  });
  test('errors', () => {
    expect(tokaError(429, { error: 'Too many posts', code: 'BOT_POSTS' })).toEqual({ status: 429, body: { code: 0, message: 'Too many posts', toka_code: 'BOT_POSTS', retry_after: 30 } });
    // Our key being wrong isn't the bot's business.
    expect(tokaError(401, { error: 'Not a bot SerikaCord vouches for.' }).status).toBe(503);
  });
});
