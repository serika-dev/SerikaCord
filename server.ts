/**
 * SerikaCord production server.
 *
 * Runs the Next.js app AND the Discord-compatible bot Gateway in a SINGLE
 * process on a SINGLE port. Bots connect to wss://<host>/api/v10/gateway; every
 * other request is handled by Next.
 *
 * Architecture: Bun.serve handles WebSocket upgrades natively and proxies all
 * HTTP traffic to an internal node:http server running Next.js on 127.0.0.1.
 * This avoids the Bun + node:http + ws upgrade incompatibility that caused
 * WebSocket connections to drop with code 1006 immediately after HELLO.
 *
 * Start:  bun server.ts   (package.json "start")
 */
// MUST be first: registers a Bun module shim so gt-next's runtime
// require("gt-next/internal/_load-translations") resolves to our disk-backed
// loader instead of the throwing placeholder stub. See gt-preload.ts.
import './gt-preload';
import { createServer } from 'node:http';
import next from 'next';
import { connectDB } from '@/lib/db';
import { api, initializeAPI } from '@/lib/api';
import { authenticateRequest } from '@/lib/services/auth';
import { GatewayHub, subscribeHubToRedis, GATEWAY_PATH } from '@/lib/gateway/core';
import { createBunGatewayTransport, type GatewaySocketData } from '@/lib/gateway/bunTransport';
import { handleCdnCompat } from '@/lib/botapi/cdnCompat';
import { config } from '@/lib/config';
import { activityFrameSource, isActivitiesHost } from '@/lib/activities/settings';
import { handleActivityRequest, withActivitySockets } from '@/lib/activities/proxy';
import { isVoiceGatewayRequest, startVoiceUdp, upgradeVoiceGateway, withVoiceSockets } from '@/lib/voice/botVoiceServer';
import { getClientIP } from '@/lib/security';
import { withCanonicalUuidPath } from '@/lib/security/canonicalIds';

const port = parseInt(process.env.PORT || '3000', 10);
const dev = process.env.NODE_ENV !== 'production';

// Force webpack (NOT Turbopack) for this custom server.
//
// Next 16 defaults programmatic dev to Turbopack, which sets process.env.TURBOPACK
// ('auto') — and gt-next disables its compile-time babel compiler whenever that env
// is truthy. Without the compiler, every <T>/gt() falls back to sha256-hashing its
// source string on EVERY render for non-default locales, saturating the main thread
// and making the app laggy + unusable on any non-English language (and translations
// still won't apply cleanly). @generaltranslation/compiler only has a webpack
// transform (no Turbopack one), so we must run on webpack.
//
// Passing `webpack: true` makes Next skip setting process.env.TURBOPACK, so gt-next
// keeps the babel compiler enabled and hashes are injected at build time (runtime is
// then just a cheap dictionary lookup). See next.config.ts and package.json (--webpack).
const app = next({ dev, webpack: true } as Parameters<typeof next>[0]);
const handle = app.getRequestHandler();

// ─── SSE lazy imports (set after initializeAPI) ──────────
// These are populated inside main() once the Elysia routes are wired up.
// handleSSE references them — they're null only before the server starts.
let registerChannelSSE: ((channelId: string, write: (data: string) => void, owner?: { userId: string; close: () => void }) => () => void) | null = null;
let registerDmSSE: ((channelId: string, write: (data: string) => void, owner?: { userId: string; close: () => void }) => () => void) | null = null;
let loadGroupForMember: typeof import('@/lib/services/groupDms').loadGroupForMember | null = null;
let checkChannelAccess: ((userId: string, channelId: string) => Promise<{ hasAccess: boolean; error?: string }>) | null = null;
let openDMChannelForViewer: typeof import('@/lib/api/dms').openDMChannelForViewer | null = null;
let registerActivitySSE: ((userId: string, write: (data: string) => void) => () => void) | null = null;

async function main() {
  await app.prepare();

  // Ensure DB/system users are ready before the gateway authenticates bots.
  try {
    await initializeAPI();
  } catch (err) {
    console.error('initializeAPI failed (continuing):', err);
    await connectDB().catch(() => {});
  }

  const frontendUrl = process.env.FRONTEND_URL;
  const redirectHosts = new Set(['serika.cc', 'www.serika.cc']);

  // ─── Internal Next.js server (node:http) ────────────────
  // Next.js needs node:http req/res. We run it on an internal port and proxy
  // from Bun.serve (which handles WebSocket natively). This is what fixes the
  // 1006 drops: ws.handleUpgrade doesn't work under Bun's node:http polyfill,
  // but Bun.serve's native WebSocket is rock-solid.
  const internalPort = port + 1;
  createServer((req, res) => {
    handle(req, res);
  }).listen(internalPort, '127.0.0.1');

  // ─── Bot Gateway (WebSocket) ─────────────────────────────
  const hub = new GatewayHub();
  await subscribeHubToRedis(hub);

  // ─── Realtime SSE fan-out bridge ─────────────────────────
  // Re-broadcast channel/DM events published to Redis onto THIS instance's SSE
  // connections, so users on every app instance receive messages simultaneously.
  try {
    const [channelMod, dmMod, activityMod, groupDmMod] = await Promise.all([
      import('@/lib/api/channels'),
      import('@/lib/api/dms'),
      import('@/lib/api/activity'),
      import('@/lib/services/groupDms'),
    ]);
    loadGroupForMember = groupDmMod.loadGroupForMember;
    registerChannelSSE = channelMod.registerRawSSEConnection;
    registerDmSSE = dmMod.registerRawDmSSEConnection;
    checkChannelAccess = channelMod.checkChannelAccess;
    openDMChannelForViewer = dmMod.openDMChannelForViewer;
    // App-wide unread/activity bus (glow, mention badges in the sidebar).
    registerActivitySSE = activityMod.registerActivityConnection;
    activityMod.startPresenceKeepalive();
    // The Redis bridges only matter for other instances (local delivery uses the
    // process-wide registries), so never let a slow/unreachable Redis block boot.
    channelMod.startChannelSSEBridge().catch((err) => console.error('Channel SSE bridge init failed:', err));
    dmMod.startDmSSEBridge().catch((err) => console.error('DM SSE bridge init failed:', err));
    activityMod.startActivitySSEBridge().catch((err) => console.error('Activity SSE bridge init failed:', err));
    // Voice bridge is optional — don't block startup if it fails.
    // Bot voice media (UDP), when VOICE_UDP_PORT is set.
    startVoiceUdp().catch((err) => console.error('[bot-voice] UDP failed:', err?.message ?? err));
    import('@/lib/api/voice').then(({ startVoiceBridge }) => {
      startVoiceBridge().catch(() => {});
    }).catch(() => {});
  } catch (err) {
    console.error('SSE bridge init failed (realtime cross-instance disabled):', err);
  }

  // Activities (CORD-92): drop participants whose frame went away, end empty instances.
  import('@/lib/services/activityInstances')
    .then((m) => m.startActivitySweeper())
    .catch((err) => console.error('Activity sweeper init failed:', err));

  // Unsaved per-server profile images (drafts older than a day): swept in
  // small batches by one instance at a time (Redis leader lock).
  Promise.all([import('@/lib/services/memberProfileMedia'), import('@/lib/realtime/processShared')])
    .then(([media, shared]) => media.startMemberMediaDraftSweeper(shared.PROCESS_INSTANCE_ID))
    .catch((err) => console.error('Member media draft sweeper init failed:', err));

  // ─── Bun.serve: native WebSocket + SSE + proxy to Next.js ──
  // Bun.serve handles WebSocket upgrades natively — no ws package, no
  // node:http upgrade event. This is what fixes the 1006 drops.
  // Gateway transport: ?v= / encoding / compress=zlib-stream, keepalive sweep,
  // and op 7 RECONNECT to every bot on SIGTERM (deploys) so they resume.
  const gateway = createBunGatewayTransport(hub);
  gateway.installShutdown();

  Bun.serve<GatewaySocketData>({
    port,
    idleTimeout: 120,
    fetch(incoming, server) {
      // Lowercase UUIDs in the path before any route sees them (canonicalIds.ts).
      const req = incoming.url.includes('/api') ? withCanonicalUuidPath(incoming) : incoming;
      const url = new URL(req.url);
      const pathname = url.pathname;

      // ─── Activities domain (CORD-92) ─────────────────────────
      // <client_id>.<ACTIVITIES_DOMAIN> is a separate site that serves third-party
      // Activities through their URL mappings (src/lib/activities/proxy.ts).
      // Nothing of SerikaCord's (API, pages, SSE, gateway) is ever served there,
      // so this runs before every other route.
      if (config.ACTIVITIES_DOMAIN && isActivitiesHost(req.headers.get('host'), config.ACTIVITIES_DOMAIN)) {
        return handleActivityRequest(req, server, getClientIP(req));
      }

      // ─── Activities calling SerikaCord's API (CORD-92) ───────
      // Like Discord's discord.com/api exception: an Activity may call the
      // Discord-compatible API with its own OAuth2 / bot token. Cookies are
      // dropped and credentials are never allowed, so its frame can't act as
      // the signed-in user.
      const activityOrigin = activityCorsOrigin(req.headers.get('origin'));
      if (activityOrigin) {
        if (!/^\/api\/(v\d+|oauth2)(\/|$)/.test(pathname)) {
          return new Response(JSON.stringify({ message: '403: Forbidden', code: 0 }), { status: 403, headers: { 'Content-Type': 'application/json' } });
        }
        if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: activityCorsHeaders(activityOrigin) });
        const headers = new Headers(req.headers);
        headers.delete('cookie');
        return handleApiRequest(new Request(req, { headers })).then((res) => withActivityCors(res, activityOrigin));
      }

      // ─── Domain redirect ────────────────────────────────────
      // serika.cc is the short-link domain → send everything to prod
      // (FRONTEND_URL / serika.chat).
      if (frontendUrl && redirectHosts.has(req.headers.get('host')?.split(':')[0] || '')) {
        // Single-segment paths (e.g. /serika, /abc123) are invite codes — send
        // them to /invite/CODE so serika.cc/serika → serika.chat/invite/serika.
        const segments = pathname.split('/').filter(Boolean);
        const targetPath =
          segments.length === 1 && segments[0] !== 'api'
            ? `/invite/${segments[0]}`
            : pathname;
        // Rebase onto FRONTEND_URL by taking only path+query — passing the
        // absolute req.url as the first arg to `new URL` would ignore the base
        // and redirect serika.cc → serika.cc (an infinite reload loop).
        const target = new URL(`${targetPath}${url.search}`, frontendUrl);
        return Response.redirect(target.href, 301);
      }

      // ─── Bot voice gateway (Discord voice protocol) ──────────
      // Any path on VOICE_PUBLIC_HOST, or /voice-gateway (docs/architecture/voice-sfu.md).
      if (isVoiceGatewayRequest(req, pathname)) {
        return upgradeVoiceGateway(req, server);
      }

      // ─── WebSocket upgrade for gateway ──────────────────────
      // A plain GET (no Upgrade header) is Discord's REST `GET /gateway`, which
      // the Elysia bot API answers with `{ url }`.
      if (pathname === GATEWAY_PATH && req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        return gateway.upgrade(req, server);
      }

      // ─── SSE fast-path ───────────────────────────────────────
      const channelMatch = pathname.match(/^\/api\/channels\/([^/]+)\/stream$/);
      const dmMatch = pathname.match(/^\/api\/dms\/([^/]+)\/stream$/);
      if (channelMatch || dmMatch) {
        return handleSSE(req, channelMatch?.[1], dmMatch?.[1]);
      }
      const groupDmMatch = pathname.match(/^\/api\/group-dms\/([0-9a-fA-F-]{36})\/stream$/);
      if (groupDmMatch) {
        return handleGroupDmSSE(req, groupDmMatch[1]);
      }
      if (pathname === '/api/users/@me/activity') {
        return handleActivitySSE(req);
      }

      // ─── Discord CDN compatibility for bots (WP6) ─────────────
      // /cdn-compat/avatars/{id}/{hash}.png etc. 302 to our own CDN only
      // (src/lib/botapi/cdnCompat.ts). Point discord.js `rest.cdn` /
      // discord.py `Asset.BASE` at <host>/cdn-compat.
      if (pathname.startsWith('/cdn-compat/')) {
        return handleCdnCompat(req);
      }

      // ─── REST API straight to Elysia ─────────────────────────
      // Skips the loopback hop through Next (and its middleware) for every API
      // call, and keeps all API state (SSE registries, caches) in this one
      // module copy instead of splitting it between Bun's and Next's.
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        return handleApiRequest(req);
      }

      // ─── Proxy everything else to internal Next.js server ───
      // req.url is absolute in Bun.serve; use only the path+query to route to
      // the internal loopback server. Original headers (including Host) are
      // preserved so Next.js sees the real public hostname.
      const reqUrl = new URL(req.url);
      const proxyUrl = new URL(`${reqUrl.pathname}${reqUrl.search}`, `http://127.0.0.1:${internalPort}`);
      const proxyReq = new Request(proxyUrl, {
        method: req.method,
        headers: req.headers,
        body: req.body,
      });
      return fetch(proxyReq, { redirect: 'manual' }).then(withActivitiesFrameSrc);
    },
    websocket: withVoiceSockets(withActivitySockets(gateway.websocket)),
  });

  console.log(`🚀 SerikaCord ready on http://0.0.0.0:${port}`);
  console.log(`🔌 Gateway on ws://0.0.0.0:${port}${GATEWAY_PATH}`);
  console.log(`📡 SSE fast-path active for /api/channels/*/stream, /api/dms/*/stream and /api/group-dms/*/stream`);

  // Start Discord Bot real-time listener — only one instance should run
  // the bot to avoid duplicate gateway connections. Use a Redis lock with
  // a TTL so if the active instance crashes, another picks it up.
  // Set DISABLE_DISCORD_BOT=1 on canary/dev to skip entirely.
  if (process.env.DISABLE_DISCORD_BOT === '1' || process.env.DISABLE_DISCORD_BOT === 'true') {
    console.log('[Discord Bot] DISABLE_DISCORD_BOT is set — skipping bot startup.');
  } else {
  (async () => {
  const redis = (await import('@/lib/db/redis')).getRedis();
  const instanceId = `${process.pid}-${Date.now()}`;
  const LOCK_KEY = 'serikacord:discord-bot-lock';
  const LOCK_TTL = 60; // seconds

  async function tryAcquireBotLock(): Promise<boolean> {
    if (!redis) return true; // No Redis — assume single instance
    try {
      const result = await redis.set(LOCK_KEY, instanceId, 'EX', LOCK_TTL, 'NX');
      return result === 'OK';
    } catch {
      return true; // Redis error — assume single instance
    }
  }

  async function renewBotLock(): Promise<boolean> {
    if (!redis) return true;
    try {
      const current = await redis.get(LOCK_KEY);
      if (current !== instanceId) return false;
      await redis.expire(LOCK_KEY, LOCK_TTL);
      return true;
    } catch {
      return true;
    }
  }

  let botLockHeld = false;
  let botLockTimer: ReturnType<typeof setInterval> | null = null;

  async function startBotIfLeader() {
    botLockHeld = await tryAcquireBotLock();
    if (!botLockHeld) {
      console.log('[Discord Bot] Another instance is running the bot — skipping startup.');
      // Retry every 15s in case the leader crashes
      botLockTimer = setInterval(async () => {
        if (await tryAcquireBotLock()) {
          if (botLockTimer) clearInterval(botLockTimer);
          botLockTimer = null;
          botLockHeld = true;
          console.log('[Discord Bot] Acquired leadership — starting bot now.');
          import('@/lib/discord/bot').then(({ startDiscordBot }) => {
            startDiscordBot().catch((err) => console.error('[Discord Bot] Startup failed:', err));
          }).catch((err) => console.error('[Discord Bot] Import failed:', err));
          // Start renewal timer
          setInterval(async () => {
            if (!(await renewBotLock())) {
              console.warn('[Discord Bot] Lost leadership — bot may duplicate. Stopping renewal.');
            }
          }, LOCK_TTL * 500); // Renew at half TTL
        }
      }, 15000);
      return;
    }

    console.log('[Discord Bot] Acquired leadership — starting bot.');
    import('@/lib/discord/bot').then(({ startDiscordBot }) => {
      startDiscordBot().catch((err) => console.error('[Discord Bot] Startup failed:', err));
    }).catch((err) => console.error('[Discord Bot] Import failed:', err));

    // Renew lock periodically
    setInterval(async () => {
      if (!(await renewBotLock())) {
        console.warn('[Discord Bot] Lost leadership — bot may duplicate. Stopping renewal.');
      }
    }, LOCK_TTL * 500); // Renew at half TTL
  }

  void startBotIfLeader();
  })(); // end async IIFE
  } // end else (DISABLE_DISCORD_BOT check)

  // Deleted-content retention purge (Privacy Policy: things you delete are
  // erased within 30 days). Off unless RETENTION_PURGE_ENABLED=1, and only
  // logs what it would delete unless RETENTION_PURGE_DRY_RUN=0 too. Hourly,
  // small batches, one instance at a time (Redis lock). See .env.example.
  import('@/lib/services/retentionPurge')
    .then((m) => m.startRetentionPurgeScheduler())
    .catch((err) => console.error('[retention] Scheduler init failed:', err));

  // Serika-wide account standing: retries Trust & Safety reports that didn't
  // reach Serika Accounts (every 30s, rows claimed with SKIP LOCKED so
  // instances don't double-send). Off with ACCOUNTS_STANDING_DISABLED=1.
  // See src/lib/services/accountsStanding.ts.
  import('@/lib/services/accountsStanding')
    .then((m) => m.startAccountsStandingOutbox())
    .catch((err) => console.error('[standing] Outbox init failed:', err));

  // YouTube upload / Twitch go-live notifications for servers with the
  // integration on (one instance per pass, Redis lock). Off with
  // INTEGRATION_NOTIFICATIONS_DISABLED=1. See src/lib/integrations/poller.ts.
  import('@/lib/integrations/poller')
    .then((m) => m.startIntegrationPoller())
    .catch((err) => console.error('[integrations] Poller init failed:', err));
}

main().catch((err: unknown) => {
  console.error('Fatal server error:', err);
  process.exit(1);
});

// ─── API handler ──────────────────────────────────────────
// Discord serves webhook token routes unversioned too (/api/webhooks/{id}/{token},
// its /messages/... and GET/PATCH/DELETE), and tools like Serika Hooks and
// Discohook use that form. Our unversioned router only has the execute POST
// (which also takes legacy /api/webhooks/{channel_id}/{token} URLs), so every
// other method or sub-path goes to the Discord-compatible /api/v10 routes.
const UNVERSIONED_WEBHOOK = /^\/api\/webhooks\/([^/]+)\/([^/]+)(\/.*)?$/;

function versionWebhookRequest(req: Request): Request {
  const url = new URL(req.url);
  const m = url.pathname.match(UNVERSIONED_WEBHOOK);
  if (!m || (req.method === 'POST' && !m[3])) return req;
  url.pathname = `/api/v10${url.pathname.slice('/api'.length)}`;
  return new Request(url, req);
}

// Webhook token routes are authorised by the token in the URL, never by a
// cookie, so — like Discord — any website may call them (Serika Hooks,
// Discohook-style tools). They get `Access-Control-Allow-Origin: *` without
// credentials; the cookie-auth API keeps its ALLOWED_ORIGINS list.
const WEBHOOK_TOKEN_ROUTE = /^\/api(?:\/v\d+)?\/webhooks\/[^/]+\/[^/]+(?:\/.*)?$/;
const WEBHOOK_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Audit-Log-Reason',
  'Access-Control-Expose-Headers': 'Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, X-RateLimit-Reset-After, X-RateLimit-Bucket',
  'Access-Control-Max-Age': '86400',
};

function withWebhookCors(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.delete('Access-Control-Allow-Credentials');
  for (const [k, v] of Object.entries(WEBHOOK_CORS_HEADERS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * Pages may frame Activity origins (CORD-92). The CSP is built at build time
 * (next.config.ts) but the Activities domain is runtime config, so its
 * frame-src source is added here, to frame-src only.
 */
function withActivitiesFrameSrc(res: Response): Response {
  if (!config.ACTIVITIES_DOMAIN) return res;
  const csp = res.headers.get('content-security-policy');
  if (!csp || !csp.includes('frame-src ')) return res;
  const headers = new Headers(res.headers);
  headers.set('content-security-policy', csp.replace('frame-src ', `frame-src ${activityFrameSource(config.ACTIVITIES_DOMAIN)} `));
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** The Origin header when it is an Activity's own origin (https://<client_id>.<ACTIVITIES_DOMAIN>), else null. */
function activityCorsOrigin(origin: string | null): string | null {
  if (!origin || !config.ACTIVITIES_DOMAIN) return null;
  try {
    const u = new URL(origin);
    if (u.protocol !== 'https:' || u.hostname === config.ACTIVITIES_DOMAIN) return null;
    return isActivitiesHost(u.hostname, config.ACTIVITIES_DOMAIN) ? u.origin : null;
  } catch {
    return null;
  }
}

function activityCorsHeaders(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Audit-Log-Reason',
    'Access-Control-Expose-Headers': 'X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, X-RateLimit-Reset-After, X-RateLimit-Bucket, Retry-After',
    'Access-Control-Max-Age': '600',
    'Vary': 'Origin',
  };
}

function withActivityCors(res: Response, origin: string): Response {
  const headers = new Headers(res.headers);
  headers.delete('access-control-allow-credentials');
  headers.delete('set-cookie');
  for (const [k, v] of Object.entries(activityCorsHeaders(origin))) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

async function handleApiRequest(req: Request): Promise<Response> {
  if (WEBHOOK_TOKEN_ROUTE.test(new URL(req.url).pathname)) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: WEBHOOK_CORS_HEADERS });
    return withWebhookCors(await handleApiRequestInner(req));
  }
  return handleApiRequestInner(req);
}

// Discord answers with exactly `application/json`, and discord.py only parses
// a body as JSON when the header matches that exactly; Bun's Response.json()
// adds `;charset=utf-8`. Bot API paths (/api/v<n>/...) get Discord's header.
const BOT_API_PATH = /^\/api\/v\d+\//;

function withDiscordJsonType(res: Response): Response {
  const type = res.headers.get('content-type');
  if (!type || !/^application\/json\s*;/i.test(type)) return res;
  const headers = new Headers(res.headers);
  headers.set('content-type', 'application/json');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

async function handleApiRequestInner(req: Request): Promise<Response> {
  try {
    const res = await api.handle(versionWebhookRequest(req));
    return BOT_API_PATH.test(new URL(req.url).pathname) ? withDiscordJsonType(res) : res;
  } catch (err) {
    console.error('[API] Unhandled error:', err);
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

// ─── SSE handler ──────────────────────────────────────────
// Writes events directly to the raw HTTP socket instead of going through
// Next.js route handlers (which buffer ReadableStream bodies and delay/batch
// SSE events). This is what makes chat messages arrive instantly on every
// client — including background tabs and the sender's own other devices.

const SSE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache, no-store, must-revalidate, no-transform',
  'Connection': 'keep-alive',
  'X-Accel-Buffering': 'no',
};

const SSE_PING_MS = 15_000;

function parseCookies(cookieHeader: string | null | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key) cookies[key] = decodeURIComponent(rest.join('='));
  }
  return cookies;
}

function sseResponse(
  setup: (write: (data: string) => void, close: () => void) => () => void,
): Response {
  const encoder = new TextEncoder();
  let pingInterval: ReturnType<typeof setInterval> | null = null;
  let cleanup: (() => void) | null = null;
  let finished = false;
  // Idempotent teardown: runs on client disconnect (cancel) or when the server
  // ends the stream itself (e.g. the user lost access to the channel).
  const finish = () => {
    if (finished) return;
    finished = true;
    if (pingInterval) clearInterval(pingInterval);
    if (cleanup) cleanup();
  };
  const stream = new ReadableStream({
    start(controller) {
      const write = (data: string) => {
        try { controller.enqueue(encoder.encode(data)); } catch { /* closed */ }
      };
      const close = () => {
        finish();
        try { controller.close(); } catch { /* already closed */ }
      };
      cleanup = setup(write, close);
      if (finished) {
        // close() ran during setup: cleanup wasn't assigned yet when finish() ran.
        cleanup();
        return;
      }
      pingInterval = setInterval(() => {
        write('data: {"type":"ping"}\n\n');
      }, SSE_PING_MS);
    },
    cancel() {
      finish();
    },
  });
  return new Response(stream, { headers: SSE_HEADERS });
}

async function handleSSE(
  req: Request,
  channelId: string | undefined,
  recipientId: string | undefined,
): Promise<Response> {
  const cookies = parseCookies(req.headers.get('cookie'));
  const authHeader = req.headers.get('authorization');
  const { user, error: authError } = await authenticateRequest(
    authHeader,
    cookies,
  );
  if (!user) {
    return new Response(JSON.stringify({ error: authError || 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let channelKey: string;
  if (channelId) {
    const { hasAccess, error } = await checkChannelAccess!(user.id, channelId);
    if (!hasAccess) {
      return new Response(JSON.stringify({ error: error || 'Access denied' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    channelKey = channelId;
  } else if (recipientId) {
    // Reuse the DM channel; only create one when the user may start the DM
    // (recipient exists, no block, privacy allows) — same rules as sending.
    const opened = await openDMChannelForViewer!(user, recipientId);
    if (!opened.channel) {
      return new Response(JSON.stringify({ error: opened.error }), {
        status: opened.status,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    channelKey = opened.channel.id;
  } else {
    return new Response(JSON.stringify({ error: 'Missing channel or recipient ID' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return sseResponse((write, close) => {
    write('data: {"type":"connected"}\n\n');
    // Channel streams are tied to the user so they close when access is lost
    // (kick/ban/leave/role change) instead of streaming until the tab closes.
    const unregister = channelId
      ? registerChannelSSE!(channelKey, (data: string) => write(data), { userId: user.id, close })
      : registerDmSSE!(channelKey, (data: string) => write(data));
    return () => { unregister(); };
  });
}

// Group DM message stream: members only, and it closes the moment the viewer
// is removed from / leaves the group (revokeDmStreams in dms.ts).
async function handleGroupDmSSE(req: Request, channelId: string): Promise<Response> {
  const cookies = parseCookies(req.headers.get('cookie'));
  const { user, error: authError } = await authenticateRequest(req.headers.get('authorization'), cookies);
  if (!user) {
    return new Response(JSON.stringify({ error: authError || 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (!loadGroupForMember || !registerDmSSE) {
    return new Response(JSON.stringify({ error: 'Stream not ready' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const channel = await loadGroupForMember(channelId, user.id).catch(() => null);
  if (!channel) {
    return new Response(JSON.stringify({ error: 'Group DM not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const register = registerDmSSE;
  return sseResponse((write, close) => {
    write('data: {"type":"connected"}\n\n');
    const unregister = register(channel.id, (data: string) => write(data), { userId: user.id, close });
    return () => { unregister(); };
  });
}

async function handleActivitySSE(req: Request): Promise<Response> {
  const cookies = parseCookies(req.headers.get('cookie'));
  const authHeader = req.headers.get('authorization');
  const { user, error: authError } = await authenticateRequest(
    authHeader,
    cookies,
  );
  if (!user) {
    return new Response(JSON.stringify({ error: authError || 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (!registerActivitySSE) {
    return new Response(JSON.stringify({ error: 'Activity stream not ready' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const register = registerActivitySSE;
  return sseResponse((write) => {
    write('data: {"type":"connected"}\n\n');
    const unregister = register(user.id, (data: string) => write(data));
    return () => { unregister(); };
  });
}
