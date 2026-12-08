import { Elysia, t } from 'elysia';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { config } from '../config';
import {
  verifyEmail,
  resetPassword,
  deleteSession,
  verifyToken,
  invalidateTokenVerifyCache,
  handleDiscordOAuth,
  authenticateRequest,
  createSession,
  isLoggedOutAccountsToken,
} from '../services/auth';
import { cache, getRedis } from '../db/redis';
import { UserConnection, User, Server } from '../models';
import { getPlatformSettings } from '../models/PlatformSettings';
import { OAUTH_VERIFIED_KEY } from '../connections/policy';
import {
  allowedServerOAuthProviders,
  checkServerLinkTarget,
  serverLinkReturnPath,
  serverOwnedCapacity,
} from '../connections/serverOwned';
import { checkRateLimit, getClientIP } from '../security';
import {
  accountsRegister,
  accountsLogin,
  accountsRefresh,
  accountsVerifyEmail,
  accountsResendVerification,
  accountsForgotPassword,
  accountsResetPassword,
  accountsInternalGetUser,
  accountsLogout,
  accountsExchangeHandoffCode,
  type AccountsUser,
} from '../services/accountsClient';
import {
  CLEAR_HANDOFF_COOKIE,
  HANDOFF_COOKIE,
  HANDOFF_REDIS_PREFIX,
  HANDOFF_TTL_SECONDS,
  buildHandoffStartUrl,
  createPkcePair,
  handoffCookie,
  isValidFlowId,
  isValidHandoffCode,
  isValidHandoffState,
  mapExchangeResult,
  newFlowId,
  parseHandoffFlow,
  passThroughLoginCode,
  randomUrlSafe,
  readCookie,
  resolveHandoffCallbackUrl,
  secureEquals,
  type HandoffFlow,
} from '../services/accountsHandoff';
import {
  DEFAULT_NEXT_PATH,
  HANDOFF_START_PATH,
  loginReturnPath,
  sanitizeNextPath,
  type HandoffErrorCode,
  parseHandoffProvider,
} from '../accountsHandoff';
import {
  parseSavedAccounts,
  encodeSavedAccountsCookie,
  upsertSavedAccount,
  removeSavedAccount,
  toPublicSavedAccounts,
  parseOAuthStateCookie,
  checkSteamAssertion,
  buildSteamCheckAuthBody,
  isSteamCheckAuthValid,
  STEAM_OPENID_ENDPOINT,
} from '../services/authPolicy';

function getAccountEmail(user: { email?: string | null; username: string }): string {
  return user.email || `${user.username}@serika.dev`;
}

async function getLocalUserFromToken(token: string) {
  const result = await authenticateRequest(`Bearer ${token}`, { auth_token: token });
  return result.user;
}

// Emit several cookies. Elysia only splits an array into separate Set-Cookie
// headers under the lowercase key; a 'Set-Cookie' array (or a ', ' join) is
// sent as ONE header, which browsers parse as a single mangled cookie.
function setCookies(set: { headers: unknown }, cookies: string[]): void {
  (set.headers as Record<string, string | string[]>)['set-cookie'] = cookies;
}

// ── QR login: who is asking ─────────────────────────────────────────────────
// The approving device is shown the requesting device's browser, OS and
// (with Cloudflare's country header) country, so a code someone forwarded
// ("scan this to get your reward") looks like what it is.
type QrRequester = { browser: string | null; os: string | null; country: string | null; userAgent: string | null; ip: string | null };

function describeQrRequester(request: Request): QrRequester {
  const ua = request.headers.get('user-agent') || '';
  let browser: string | null = null;
  if (/SerikaCord|Tauri/i.test(ua)) browser = 'SerikaCord';
  else if (ua.includes('Edg/')) browser = 'Edge';
  else if (ua.includes('OPR/') || ua.includes('Opera')) browser = 'Opera';
  else if (ua.includes('Firefox/') || ua.includes('FxiOS/')) browser = 'Firefox';
  else if (ua.includes('Chrome/') || ua.includes('CriOS/')) browser = 'Chrome';
  else if (ua.includes('Safari/')) browser = 'Safari';
  let os: string | null = null;
  if (ua.includes('Android')) os = 'Android';
  else if (/iPhone|iPad|iPod/.test(ua)) os = 'iOS';
  else if (ua.includes('Windows')) os = 'Windows';
  else if (ua.includes('Mac OS X') || ua.includes('Macintosh')) os = 'macOS';
  else if (ua.includes('CrOS')) os = 'ChromeOS';
  else if (ua.includes('Linux')) os = 'Linux';
  const cc = (request.headers.get('cf-ipcountry') || '').trim().toUpperCase();
  const ip = getClientIP(request);
  return {
    browser,
    os,
    // XX = unknown, T1 = Tor (Cloudflare).
    country: /^[A-Z]{2}$/.test(cc) && cc !== 'XX' && cc !== 'T1' ? cc : null,
    userAgent: ua ? ua.slice(0, 512) : null,
    ip: ip && ip !== 'unknown' ? ip : null,
  };
}

const CLEAR_AUTH_COOKIES = [
  'auth_token=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0',
  'refresh_token=; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/refresh; Max-Age=0',
];

// ── OAuth connection state ──────────────────────────────────────────────────
// The state cookie carries `<provider>:<random nonce>`; the nonce maps to the
// user who started the flow in Redis. A cookie naming a user id directly could
// be hand-crafted to attach a connection (or a Discord login identity) to
// someone else's account. A server link (Server Settings → Server Connections
// → Link account) also stores the server; the callback then saves the account
// on the server instead of the user's profile, after checking again that the
// signed-in user started the flow and still owns the server.
const OAUTH_STATE_TTL = 600;

type OAuthTarget = { userId: string; serverId: string | null };

async function createOAuthState(provider: string, userId: string, serverId?: string): Promise<string> {
  const nonce = randomBytes(24).toString('hex');
  await cache.set(`oauthstate:${nonce}`, serverId ? { provider, userId, serverId } : { provider, userId }, OAUTH_STATE_TTL);
  return `${provider}:${nonce}`;
}

/**
 * Resolve (and burn) a state cookie to the user (and server, for a server link)
 * that initiated the flow. With `queryState` (OAuth2 providers, which echo the
 * `state` we sent), the callback's state must equal the cookie's nonce too.
 */
async function consumeOAuthState(provider: string, cookieValue: unknown, queryState?: unknown): Promise<OAuthTarget | null> {
  const nonce = parseOAuthStateCookie(cookieValue, provider);
  if (!nonce) return null;
  const key = `oauthstate:${nonce}`;
  const entry = await cache.get<{ provider?: string; userId?: string; serverId?: unknown }>(key);
  if (!entry || entry.provider !== provider || !entry.userId) return null;
  // Burn the nonce whatever happens next: one attempt per flow.
  await cache.del(key);
  if (queryState !== undefined && !secureEquals(queryState, nonce)) return null;
  return { userId: entry.userId, serverId: typeof entry.serverId === 'string' ? entry.serverId : null };
}

/** The user the request's auth cookie belongs to (OAuth callbacks are top-level GETs, so it's sent). */
async function cookieUserId(cookie: unknown): Promise<string | null> {
  const token = (cookie as Record<string, { value?: unknown }>).auth_token?.value;
  if (typeof token !== 'string' || !token) return null;
  const { user } = await authenticateRequest(null, { auth_token: token });
  return user?.id ?? null;
}

const frontendBase = () => config.FRONTEND_URL || config.API_BASE_URL;

/** An OAuth callback error: back to User Settings, or to Server Settings for a server link. */
function connectionFail(redirectBase: string, code: string, target: OAuthTarget | null, clearCookie: string): Response {
  return target?.serverId
    ? serverLinkRedirect(target.serverId, { error: code }, clearCookie)
    : oauthRedirect(`${redirectBase}&error=${code}`);
}

/** Redirect back to Server Settings → Server Connections with a result. */
function serverLinkRedirect(serverId: string, result: { linked?: string; error?: string }, setCookie?: string | string[]): Response {
  return oauthRedirect(`${frontendBase()}${serverLinkReturnPath(serverId, result)}`, setCookie);
}

/**
 * May the signed-in user (still) link `provider` to the target server? Null
 * when yes, else an error code for the redirect.
 */
async function serverLinkProblem(provider: string, target: { userId: string; serverId: string }, cookie: unknown): Promise<string | null> {
  const [authUserId, server, settings] = await Promise.all([
    cookieUserId(cookie).catch(() => null),
    Server.findById(target.serverId).catch(() => null),
    getPlatformSettings(),
  ]);
  const verdict = checkServerLinkTarget(
    { provider, userId: target.userId, serverId: target.serverId },
    { provider, authUserId, serverOwnerId: server?.ownerId },
  );
  if (verdict !== 'ok') return verdict;
  const allowed: string[] = allowedServerOAuthProviders(settings, configuredOAuthConnectionProviders());
  if (!allowed.includes(provider)) return 'provider_disabled';
  return null;
}

/** Saves an account an OAuth sign-in proved on the server (identity only, no tokens) and returns to settings. */
async function finishServerLink(
  provider: string,
  target: { userId: string; serverId: string },
  identity: { accountId: string; username?: string; displayName?: string; avatar?: string },
  cookie: unknown,
  clearCookie: string,
): Promise<Response> {
  const problem = await serverLinkProblem(provider, target, cookie);
  if (problem) return serverLinkRedirect(target.serverId, { error: problem }, clearCookie);
  if (!identity.accountId) return serverLinkRedirect(target.serverId, { error: 'session_failed' }, clearCookie);
  const { listServerOwnedConnections, upsertServerOAuthConnection } = await import('../services/serverOwnedConnections');
  const rows = await listServerOwnedConnections(target.serverId, { fresh: true });
  const relink = rows.some((r) => r.provider === provider && r.accountId === identity.accountId);
  if (!relink && serverOwnedCapacity(rows, 'oauth') !== 'ok') {
    return serverLinkRedirect(target.serverId, { error: 'too_many' }, clearCookie);
  }
  await upsertServerOAuthConnection(target.serverId, target.userId, provider, identity);
  return serverLinkRedirect(target.serverId, { linked: provider }, clearCookie);
}

// Raw 302 redirect. Elysia's `redirect()` helper mutates an immutable Response
// header map under the Next.js adapter ("TypeError: immutable"), so we return a
// plain Response with an explicit Location header (and optional Set-Cookie).
function oauthRedirect(url: string, setCookie?: string | string[]): Response {
  const headers = new Headers({ Location: url });
  if (setCookie) {
    for (const c of Array.isArray(setCookie) ? setCookie : [setCookie]) {
      headers.append('Set-Cookie', c);
    }
  }
  return new Response(null, { status: 302, headers });
}

/** oauthRedirect for the passkey hand-off: never cached, no Referer onward. */
function handoffRedirect(url: string, setCookie?: string | string[]): Response {
  const res = oauthRedirect(url, setCookie);
  res.headers.set('Cache-Control', 'no-store');
  res.headers.set('Referrer-Policy', 'no-referrer');
  return res;
}

/** Connection providers this deployment has credentials for (OAuth2 / OpenID + Last.fm). */
export function configuredOAuthConnectionProviders(): string[] {
  const out = Object.entries(OAUTH2_PROVIDERS)
    .filter(([, p]) => Boolean(p.clientId && p.clientSecret))
    .map(([id]) => id);
  if (config.LASTFM_API_KEY && config.LASTFM_API_SECRET) out.push('lastfm');
  return out;
}

// ── OAuth2 provider configurations ──────────────────────────────────────────
// Each provider reads client ID/secret from env vars and implements:
//   getAuthUrl  – build the provider's authorisation URL
//   exchangeCode – swap the auth code for an access token
//   fetchUser   – call the provider's /me endpoint for user info
interface OAuth2Provider {
  clientId: string;
  clientSecret: string;
  scopes: string;
  /** `state` is the flow's nonce; the callback requires it back (CSRF). */
  getAuthUrl: (clientId: string, redirectUri: string, scopes: string, state: string) => string;
  exchangeCode: (clientId: string, clientSecret: string, code: string, redirectUri: string) => Promise<{ access_token: string; refreshToken?: string }>;
  fetchUser: (accessToken: string) => Promise<{ accountId: string; username?: string; displayName?: string; avatar?: string }>;
}

const OAUTH2_PROVIDERS: Record<string, OAuth2Provider> = {
  github: {
    clientId: process.env.GITHUB_CLIENT_ID || '',
    clientSecret: process.env.GITHUB_CLIENT_SECRET || '',
    scopes: 'read:user',
    getAuthUrl: (clientId, redirectUri, _scopes, state) =>
      `https://github.com/login/oauth/authorize?client_id=${clientId}&redirect_uri=${redirectUri}&scope=read:user&state=${encodeURIComponent(state)}`,
    exchangeCode: async (_clientId, clientSecret, code, redirectUri) => {
      const resp = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: _clientId, client_secret: clientSecret, code, redirect_uri: redirectUri }),
      });
      const data = await resp.json() as { access_token?: string; refresh_token?: string };
      return { access_token: data.access_token || '', refreshToken: data.refresh_token };
    },
    fetchUser: async (accessToken) => {
      const resp = await fetch('https://api.github.com/user', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const data = await resp.json() as { id?: number; login?: string; name?: string; avatar_url?: string };
      return {
        accountId: String(data.id || ''),
        username: data.login,
        displayName: data.name || data.login,
        avatar: data.avatar_url,
      };
    },
  },

  spotify: {
    clientId: process.env.SPOTIFY_CLIENT_ID || '',
    clientSecret: process.env.SPOTIFY_CLIENT_SECRET || '',
    scopes: 'user-read-private user-read-email',
    getAuthUrl: (clientId, redirectUri, scopes, state) =>
      `https://accounts.spotify.com/authorize?client_id=${clientId}&response_type=code&redirect_uri=${redirectUri}&scope=${encodeURIComponent(scopes)}&state=${encodeURIComponent(state)}`,
    exchangeCode: async (clientId, clientSecret, code, redirectUri) => {
      const resp = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          client_secret: clientSecret,
        }),
      });
      const data = await resp.json() as { access_token?: string; refresh_token?: string };
      return { access_token: data.access_token || '', refreshToken: data.refresh_token };
    },
    fetchUser: async (accessToken) => {
      const resp = await fetch('https://api.spotify.com/v1/me', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const data = await resp.json() as { id?: string; display_name?: string; email?: string; images?: Array<{ url?: string }> };
      return {
        accountId: data.id || '',
        username: data.id,
        displayName: data.display_name || data.id,
        avatar: data.images?.[0]?.url,
      };
    },
  },

  twitch: {
    clientId: process.env.TWITCH_CLIENT_ID || '',
    clientSecret: process.env.TWITCH_CLIENT_SECRET || '',
    scopes: 'user:read:email',
    getAuthUrl: (clientId, redirectUri, scopes, state) =>
      `https://id.twitch.tv/oauth2/authorize?client_id=${clientId}&redirect_uri=${redirectUri}&response_type=code&scope=${encodeURIComponent(scopes)}&state=${encodeURIComponent(state)}`,
    exchangeCode: async (clientId, clientSecret, code, redirectUri) => {
      const resp = await fetch('https://id.twitch.tv/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          grant_type: 'authorization_code',
          redirect_uri: redirectUri,
        }),
      });
      const data = await resp.json() as { access_token?: string; refresh_token?: string };
      return { access_token: data.access_token || '', refreshToken: data.refresh_token };
    },
    fetchUser: async (accessToken) => {
      const resp = await fetch('https://api.twitch.tv/helix/users', {
        headers: { Authorization: `Bearer ${accessToken}`, 'Client-Id': process.env.TWITCH_CLIENT_ID || '' },
      });
      const data = await resp.json() as { data?: Array<{ id?: string; login?: string; display_name?: string; profile_image_url?: string }> };
      const u = data.data?.[0];
      if (!u) return { accountId: '' };
      return {
        accountId: u.id || '',
        username: u.login,
        displayName: u.display_name || u.login,
        avatar: u.profile_image_url,
      };
    },
  },

  steam: {
    clientId: process.env.STEAM_API_KEY || '',
    clientSecret: process.env.STEAM_API_KEY || '',
    scopes: '',
    // OpenID 2.0: no `state`; the callback checks the signed assertion (and
    // its return_to) with Steam instead.
    getAuthUrl: (_clientId, redirectUri) =>
      `https://steamcommunity.com/openid/login?openid.ns=http://specs.openid.net/auth/2.0&openid.mode=checkid_setup&openid.return_to=${redirectUri}&openid.realm=${redirectUri}&openid.identity=http://specs.openid.net/auth/2.0/identifier_select&openid.claimed_id=http://specs.openid.net/auth/2.0/identifier_select`,
    exchangeCode: async () => {
      // Steam uses OpenID, not OAuth2 code exchange — the "code" is the SteamID
      // extracted from the openid.identity return URL. We handle it in fetchUser.
      return { access_token: '' };
    },
    fetchUser: async (steamId: string) => {
      const apiKey = process.env.STEAM_API_KEY || '';
      const resp = await fetch(`https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v0002/?key=${encodeURIComponent(apiKey)}&steamids=${encodeURIComponent(steamId)}`);
      const data = await resp.json() as { response?: { players?: Array<{ personaname?: string; avatarfull?: string }> } };
      const p = data.response?.players?.[0];
      if (!p) return { accountId: steamId };
      return {
        accountId: steamId,
        username: p.personaname,
        displayName: p.personaname,
        avatar: p.avatarfull,
      };
    },
  },

  discord: {
    clientId: config.DISCORD_CLIENT_ID,
    clientSecret: config.DISCORD_CLIENT_SECRET,
    scopes: 'identify',
    getAuthUrl: (clientId, redirectUri, scopes, state) =>
      `https://discord.com/api/oauth2/authorize?client_id=${clientId}&redirect_uri=${redirectUri}&response_type=code&scope=${encodeURIComponent(scopes)}&state=${encodeURIComponent(state)}`,
    exchangeCode: async (clientId, clientSecret, code, redirectUri) => {
      const resp = await fetch('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
        }),
      });
      const data = await resp.json() as { access_token?: string; refresh_token?: string };
      return { access_token: data.access_token || '', refreshToken: data.refresh_token };
    },
    fetchUser: async (accessToken) => {
      const resp = await fetch('https://discord.com/api/users/@me', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const data = await resp.json() as { id?: string; username?: string; avatar?: string; discriminator?: string; global_name?: string };
      const avatar = data.avatar
        ? `https://cdn.discordapp.com/avatars/${data.id}/${data.avatar}.${data.avatar.startsWith('a_') ? 'gif' : 'png'}`
        : `https://cdn.discordapp.com/embed/avatars/${parseInt(data.discriminator || '0') % 5}.png`;
      return {
        accountId: data.id || '',
        username: data.username,
        displayName: data.global_name || data.username,
        avatar,
      };
    },
  },
};

/**
 * Consume one point from each limiter bucket; on the first exhausted bucket
 * stamp 429 + Retry-After and return the error body to send.
 */
async function authRateLimit(
  set: { status?: number | string; headers: Record<string, string | number> },
  buckets: Array<[Parameters<typeof checkRateLimit>[0], string]>,
): Promise<{ error: string; retryAfter?: number } | null> {
  for (const [limiter, id] of buckets) {
    const result = await checkRateLimit(limiter, id);
    if (!result.success) {
      set.status = 429;
      set.headers['Retry-After'] = String(result.retryAfter ?? 60);
      return { error: 'Too many attempts. Please wait a moment and try again.', retryAfter: result.retryAfter };
    }
  }
  return null;
}

/**
 * Shared end of every accounts sign-in (password login and the passkey
 * hand-off): keep the account that was signed in on this browser in the
 * account switcher, add the new one when it maps to a local user, sync the
 * serika.moe / Discord connections, and return the cookies to set. Suspended
 * users get their cookies too: the app then shows Account Standing.
 */
async function finishAccountsSignIn(
  data: { token?: string; refreshToken?: string; user?: AccountsUser },
  cookie: Record<string, { value?: unknown } | undefined>,
): Promise<string[]> {
  // Start from current saved_accounts cookie and preserve currently logged-in account
  let savedAccounts = parseSavedAccounts(cookie.saved_accounts?.value as unknown);
  const currentToken = cookie.auth_token?.value;
  if (typeof currentToken === 'string' && currentToken) {
    const currentUser = await getLocalUserFromToken(currentToken);
    if (currentUser) {
      const email = getAccountEmail(currentUser);
      savedAccounts = upsertSavedAccount(savedAccounts, {
        email,
        username: currentUser.username,
        displayName: currentUser.displayName ?? undefined,
        avatar: currentUser.avatar ?? undefined,
        token: currentToken,
        refreshToken: typeof cookie.refresh_token?.value === 'string' ? cookie.refresh_token.value : undefined,
        savedAt: Date.now(),
      });
    }
  }

  // Add newly logged-in account only if it maps to a local SerikaCord user
  if (data.token) {
    const newUser = await getLocalUserFromToken(data.token);
    if (newUser) {
      const email = getAccountEmail(newUser);
      savedAccounts = upsertSavedAccount(savedAccounts, {
        email,
        username: newUser.username || email.split('@')[0],
        displayName: newUser.displayName ?? undefined,
        avatar: newUser.avatar ?? undefined,
        token: data.token,
        refreshToken: data.refreshToken,
        savedAt: Date.now(),
      });

      // Fetch full accounts profile if login response is missing serikaMoe/discord fields.
      // The accounts /internal/get-user endpoint already returns serikaMoeUsername/serikaMoeId
      // and (after redeployment) discordId/discordUsername.
      let accountsUser = data.user as AccountsUser & Record<string, unknown>;
      if (!accountsUser?.serikaMoeUsername || !accountsUser?.discordId) {
        try {
          const lookupKey = accountsUser?.id || email || '';
          if (lookupKey) {
            const { ok: guOk, data: guData } = await accountsInternalGetUser(lookupKey);
            if (guOk && guData.user) {
              accountsUser = { ...accountsUser, ...guData.user };
            }
          }
        } catch {
          // Best-effort — continue with whatever we have
        }
      }

      // Auto-create/update 'serika' connection using serikaMoeUsername from accounts API
      // The serika.moe profile URL is /u/<serikaMoeUsername>, not /u/<serikacord username>
      try {
        const moeUsername = accountsUser?.serikaMoeUsername?.toLowerCase() || null;
        const moeId = accountsUser?.serikaMoeId || null;
        // Only create serika connection if user has a linked serika.moe account
        if (moeUsername) {
          const existingSerikaConn = await UserConnection.findOne({ userId: newUser.id, provider: 'serika' });
          // Use the accounts service avatar (serika.moe avatar) if available,
          // fall back to the SerikaCord user avatar.
          const moeAvatar = accountsUser?.avatar || newUser.avatar || null;
          const connData = {
            accountId: moeUsername,
            username: moeUsername,
            displayName: moeUsername,
            avatar: moeAvatar,
            metadata: moeId ? { serikaMoeId: moeId } : undefined,
          };
          if (existingSerikaConn) {
            await UserConnection.updateById(existingSerikaConn.id, connData);
          } else {
            await UserConnection.create({
              userId: newUser.id,
              provider: 'serika',
              ...connData,
            });
          }
        }
      } catch (e) {
        // Non-critical — don't fail login if connection sync fails
        console.error('[Auth] Failed to auto-create serika connection:', e);
      }

      // Auto-create/update Discord connection from accounts API or local DB
      try {
        const discordId = accountsUser?.discordId || newUser.discordId || null;
        let discordUsername = accountsUser?.discordUsername || newUser.discordUsername || null;
        if (discordId) {
          const existingDiscordConn = await UserConnection.findOne({ userId: newUser.id, provider: 'discord' });
          // Fetch fresh Discord profile (avatar, username, display name) from the bot API.
          let discordAvatar: string | null = null;
          let discordDisplayName = discordUsername || newUser.username;
          try {
            const botToken = process.env.SERIKA_DISCORD_TOKEN;
            if (botToken) {
              const dUser = await fetch(`https://discord.com/api/v10/users/${discordId}`, {
                headers: { Authorization: `Bot ${botToken}` },
              });
              if (dUser.ok) {
                const dData = await dUser.json() as { username?: string; global_name?: string; avatar?: string };
                // Use the actual Discord username (not global_name) for the connection username
                if (dData.username) discordUsername = dData.username;
                // Use global_name (display name) if available, otherwise the username
                discordDisplayName = dData.global_name || dData.username || discordUsername || '';
                if (dData.avatar) {
                  const ext = dData.avatar.startsWith('a_') ? 'gif' : 'png';
                  discordAvatar = `https://cdn.discordapp.com/avatars/${discordId}/${dData.avatar}.${ext}?size=64`;
                }
              }
            }
          } catch {
            // Best-effort — avatar/name is non-critical
          }
          // discordId comes from the accounts service (linked via OAuth there).
          if (existingDiscordConn) {
            const prevMeta = (existingDiscordConn.metadata && typeof existingDiscordConn.metadata === 'object')
              ? existingDiscordConn.metadata as Record<string, unknown>
              : {};
            await UserConnection.updateById(existingDiscordConn.id, {
              accountId: discordId,
              username: discordUsername || newUser.username,
              displayName: discordDisplayName,
              avatar: discordAvatar,
              metadata: { ...prevMeta, [OAUTH_VERIFIED_KEY]: true },
            });
          } else {
            await UserConnection.create({
              userId: newUser.id,
              provider: 'discord',
              accountId: discordId,
              username: discordUsername || newUser.username,
              displayName: discordDisplayName,
              avatar: discordAvatar,
              metadata: { [OAUTH_VERIFIED_KEY]: true },
            });
          }
        }
      } catch (e) {
        console.error('[Auth] Failed to auto-create discord connection:', e);
      }
    }
  }

  // Session cookies from the accounts response (token/refreshToken directly)
  if (!data.token) return [];
  return [
    `auth_token=${data.token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 60 * 60}`,
    `refresh_token=${data.refreshToken}; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/refresh; Max-Age=${90 * 24 * 60 * 60}`,
    encodeSavedAccountsCookie(savedAccounts),
  ];
}

export const authRoutes = new Elysia({ prefix: '/auth' })
  // Register - proxies to accounts.serika.dev
  .post('/register', async ({ body, set, request }) => {
    const { email, username, password, displayName } = body;

    const limited = await authRateLimit(set, [['register', getClientIP(request)]]);
    if (limited) return limited;

    // Validate password strength
    if (password.length < 8) {
      set.status = 400;
      return { error: 'Password must be at least 8 characters' };
    }

    // Validate username format
    if (!/^[a-zA-Z0-9_]+$/.test(username)) {
      set.status = 400;
      return { error: 'Username can only contain letters, numbers, and underscores' };
    }

    try {
      const { ok, status, data } = await accountsRegister({ email, username, password, displayName });

      if (!ok) {
        set.status = status;
        return { error: data.error || 'Registration failed' };
      }

      set.status = 201;
      return { 
        success: true, 
        message: data.message || 'Account created. Please check your email to verify your account.',
        user: data.user,
      };
    } catch (error) {
      console.error('Register proxy error:', error);
      set.status = 500;
      return { error: 'Failed to connect to authentication service' };
    }
  }, {
    body: t.Object({
      email: t.String({ format: 'email' }),
      username: t.String({ minLength: 3, maxLength: 32 }),
      password: t.String({ minLength: 8, maxLength: 128 }),
      displayName: t.Optional(t.String({ maxLength: 32 })),
    }),
  })

  // Login - proxies to accounts.serika.dev
  .post('/login', async ({ body, set, headers, cookie, request }) => {
    const { email, password } = body;
    // The second step of a two-factor sign-in: the same email and password again,
    // with the authenticator (or backup) code. Serika Accounts checks it.
    const twoFactorCode = body.twoFactorCode?.replace(/\s+/g, '') || undefined;

    const clientIp = getClientIP(request);
    const limited = await authRateLimit(set, [
      ['loginIp', clientIp],
      ['login', `${clientIp}:${String(email).toLowerCase()}`],
    ]);
    if (limited) return limited;

    try {
      const { ok, status, data } = await accountsLogin(
        twoFactorCode ? { email, password, twoFactorCode } : { email, password },
        {
          userAgent: headers['user-agent'],
          // Our own resolved client IP, never the raw (spoofable) header chain.
          ip: clientIp,
        }
      );

      if (!ok) {
        set.status = status;
        // Pass the accounts code through: 403 TWO_FACTOR_REQUIRED / 400
        // TWO_FACTOR_INVALID (the login page asks for the code), 403
        // PASSKEY_REQUIRED (it offers "Sign in with passkey").
        const code = passThroughLoginCode(data.code);
        const message = data.error || 'Authentication failed';
        return code ? { error: message, message, code } : { error: message };
      }

      const cookies = await finishAccountsSignIn(data, cookie);
      if (cookies.length) setCookies(set, cookies);

      // The session lives in HttpOnly cookies only: a token in the body would be
      // readable by any page script (a client mod) and reusable from anywhere.
      return {
        success: true,
        user: data.user,
      };
    } catch (error) {
      console.error('Login proxy error:', error);
      set.status = 500;
      return { error: 'Failed to connect to authentication service' };
    }
  }, {
    body: t.Object({
      email: t.String({ format: 'email' }),
      password: t.String(),
      twoFactorCode: t.Optional(t.String({ maxLength: 32 })),
    }),
  })

  // ── Sign in with passkey (Serika Accounts hand-off) ────────────────────────
  // Passkeys only work on the accounts origin, so the browser signs in there
  // and comes back with a one-time code that only this server can redeem
  // (PKCE + state + service key). Full-page redirects throughout, so it works
  // in the desktop and mobile shells too. Flow and rules:
  // docs/architecture/security.md ("Passkey sign-in"), helpers in
  // services/accountsHandoff.ts. Never log codes, verifiers, states or tokens.
  .get('/accounts/start', async ({ query, request }) => {
    const q = query as Record<string, unknown>;
    const next = sanitizeNextPath(q.next);
    const via = parseHandoffProvider(q.via);
    const passkey = String(q.passkey) !== '0' && !via;

    const limited = await checkRateLimit('handoffStart', getClientIP(request));
    if (!limited.success) return handoffRedirect(loginReturnPath(next, { error: 'passkey_rate_limited' }));

    const production = config.NODE_ENV === 'production';
    const requestUrl = new URL(request.url);
    const redirectUri = resolveHandoffCallbackUrl({
      explicit: config.ACCOUNTS_HANDOFF_CALLBACK_URL,
      frontendUrl: config.FRONTEND_URL,
      requestOrigin: requestUrl.origin,
      production,
    });

    // The flow cookie must live on the callback's origin: if this request came
    // in on another host, restart there once (`hop` stops any loop).
    const callbackUrl = new URL(redirectUri);
    const requestHost = (request.headers.get('x-forwarded-host')?.split(',')[0] || requestUrl.host).trim().toLowerCase();
    if (production && String(q.hop) !== '1' && requestHost && callbackUrl.host.toLowerCase() !== requestHost) {
      const restart = new URL(HANDOFF_START_PATH, callbackUrl.origin);
      if (next !== DEFAULT_NEXT_PATH) restart.searchParams.set('next', next);
      if (!passkey) restart.searchParams.set('passkey', '0');
      if (via) restart.searchParams.set('via', via);
      restart.searchParams.set('hop', '1');
      return handoffRedirect(restart.toString());
    }

    const redis = getRedis();
    if (!redis) return handoffRedirect(loginReturnPath(next, { error: 'passkey_unavailable' }));

    const flowId = newFlowId();
    const state = randomUrlSafe(32);
    const { verifier, challenge } = createPkcePair();
    const flow: HandoffFlow = { state, verifier, next, redirectUri, createdAt: Date.now() };
    try {
      await redis.set(`${HANDOFF_REDIS_PREFIX}${flowId}`, JSON.stringify(flow), 'EX', HANDOFF_TTL_SECONDS);
    } catch {
      console.error('[Auth] Could not store the accounts hand-off flow');
      return handoffRedirect(loginReturnPath(next, { error: 'passkey_unavailable' }));
    }

    return handoffRedirect(
      buildHandoffStartUrl({ accountsBase: config.ACCOUNTS_PUBLIC_URL, redirectUri, state, challenge, passkey, via }),
      handoffCookie(flowId),
    );
  })

  .get('/accounts/callback', async ({ query, request, cookie }) => {
    const q = query as Record<string, unknown>;
    const fail = (code: HandoffErrorCode, next: string = DEFAULT_NEXT_PATH) =>
      handoffRedirect(loginReturnPath(next, { error: code }), CLEAR_HANDOFF_COOKIE);

    const limited = await checkRateLimit('handoffCallback', getClientIP(request));
    if (!limited.success) return fail('passkey_rate_limited');

    // Consume the flow first (single use, whatever happens next).
    const flowId = readCookie(request.headers.get('cookie'), HANDOFF_COOKIE);
    let flow: HandoffFlow | null = null;
    if (isValidFlowId(flowId)) {
      const redis = getRedis();
      if (!redis) return fail('passkey_unavailable');
      try {
        const key = `${HANDOFF_REDIS_PREFIX}${flowId}`;
        const results = await redis.multi().get(key).del(key).exec();
        flow = parseHandoffFlow(results?.[0]?.[1] ?? null);
      } catch {
        console.error('[Auth] Could not read the accounts hand-off flow');
        return fail('passkey_unavailable');
      }
    }
    if (!flow) return fail('passkey_expired');
    const next = sanitizeNextPath(flow.next);

    if (typeof q.error === 'string' && q.error) return fail('passkey_cancelled', next);
    if (!isValidHandoffCode(q.code) || !isValidHandoffState(q.state) || !secureEquals(q.state, flow.state)) {
      return fail('passkey_expired', next);
    }

    const result = await accountsExchangeHandoffCode({
      code: q.code,
      redirectUri: flow.redirectUri,
      codeVerifier: flow.verifier,
      state: flow.state,
    });
    const errorCode = mapExchangeResult(result);
    if (errorCode) {
      if (result.data?.error === 'Invalid service key') {
        console.error('[Auth] Accounts refused the service key on the hand-off exchange (check AUTH_INTERNAL_KEY)');
      }
      return fail(errorCode, next);
    }

    try {
      // Same end state as a password login (session cookies, account
      // switcher, connection sync). The login page then clears the message
      // cache and continues to `next`.
      const cookies = await finishAccountsSignIn(result.data, cookie);
      if (!cookies.length) return fail('passkey_failed', next);
      return handoffRedirect(loginReturnPath(next, { signed_in: '1' }), [...cookies, CLEAR_HANDOFF_COOKIE]);
    } catch {
      console.error('[Auth] Accounts hand-off sign-in failed');
      return fail('passkey_failed', next);
    }
  })

  // ── QR login ───────────────────────────────────────────────────────────────
  // Log a device in by scanning/opening a QR code from an already-authenticated
  // device (Discord-style). Flow:
  //   1. The unauthenticated device calls POST /qr/create and renders the token
  //      as a QR code pointing at https://serika.chat/qr/<token>.
  //   2. It polls GET /qr/:token/status.
  //   3. An authenticated device opens that URL, sees a confirmation screen, and
  //      calls POST /qr/:token/approve. We mint a FRESH session for that user and
  //      stash the new tokens against the QR token.
  //   4. The waiting device's next poll returns "approved", we set its auth
  //      cookies from the stashed tokens, and burn the QR token (single-use).
  .post('/qr/create', async ({ set, request }) => {
    const limited = await authRateLimit(set, [['qrCreate', getClientIP(request)]]);
    if (limited) return limited;
    const requester = describeQrRequester(request);
    const token = randomBytes(32).toString('hex');
    // Only the browser that asked for the code may collect the session: a
    // secret in an HttpOnly cookie, stored hashed with the code. Stops login
    // CSRF (sending someone to an approved code's status URL) and page scripts
    // handing a code to someone else's browser.
    const pollSecret = randomBytes(32).toString('hex');
    const now = Date.now();
    const ttlSeconds = 120; // QR codes are short-lived
    await cache.set(`qrlogin:${token}`, {
      status: 'pending',
      createdAt: now,
      pollHash: createHash('sha256').update(pollSecret).digest('hex'),
      // Shown on the approve screen; the new session is recorded as this
      // device's, not the approver's. Kept only for the code's 2 minutes.
      requester,
    }, ttlSeconds);
    // One cookie per code (its own path), so a second login tab doesn't void the first's.
    setCookies(set, [`qr_poll=${pollSecret}; HttpOnly; Secure; SameSite=Strict; Path=/api/auth/qr/${token}; Max-Age=${ttlSeconds}`]);
    set.status = 201;
    return {
      token,
      // Absolute URL the approving device should open.
      url: `${config.FRONTEND_URL || config.API_BASE_URL}/qr/${token}`,
      expiresAt: now + ttlSeconds * 1000,
      pollIntervalMs: 2000,
    };
  })

  // Poll the QR token status. Called by the WAITING (unauthenticated) device.
  // On "approved" this sets the auth cookies and consumes the token.
  .get('/qr/:token/status', async ({ params, set, cookie }) => {
    const entry = await cache.get<any>(`qrlogin:${params.token}`);
    if (!entry) {
      set.status = 404;
      return { status: 'expired' };
    }
    // Not the browser that created this code: it never gets the session.
    const pollCookie = (cookie as Record<string, { value?: unknown }>).qr_poll?.value;
    const given = typeof pollCookie === 'string' ? createHash('sha256').update(pollCookie).digest() : null;
    const expected = typeof entry.pollHash === 'string' ? Buffer.from(entry.pollHash, 'hex') : null;
    if (!given || !expected || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      set.status = 403;
      return { status: 'expired' };
    }

    if (entry.status === 'approved' && entry.tokens) {
      // Hand the freshly-minted session to this device, then burn the token so
      // it can never be replayed.
      await cache.del(`qrlogin:${params.token}`);
      setCookies(set, [
        `auth_token=${entry.tokens.accessToken}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 60 * 60}`,
        `refresh_token=${entry.tokens.refreshToken}; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/refresh; Max-Age=${90 * 24 * 60 * 60}`,
      ]);
      return {
        status: 'approved',
        user: entry.user ?? null,
      };
    }

    return { status: entry.status };
  })

  // Mark the QR token as "scanned" (so the waiting device can show "Scanned —
  // confirm on your other device") and tell the approving device which device
  // is asking. Signed-in users only: the answer describes the requester.
  .post('/qr/:token/scan', async ({ params, headers, cookie, set }) => {
    const cookieToken = cookie.auth_token?.value;
    const auth = await authenticateRequest(
      headers.authorization ?? null,
      typeof cookieToken === 'string' ? { auth_token: cookieToken } : {}
    );
    if (!auth.user) {
      set.status = 401;
      return { error: 'Not authenticated' };
    }
    const key = `qrlogin:${params.token}`;
    const entry = await cache.get<any>(key);
    if (!entry) {
      set.status = 404;
      return { status: 'expired' };
    }
    if (entry.status === 'pending') {
      const ttl = Math.max(1, Math.ceil((entry.createdAt + 120000 - Date.now()) / 1000));
      await cache.set(key, { ...entry, status: 'scanned' }, ttl);
    }
    const requester = (entry.requester ?? {}) as Partial<QrRequester>;
    return {
      status: entry.status === 'pending' ? 'scanned' : entry.status,
      device: {
        browser: requester.browser ?? null,
        os: requester.os ?? null,
        country: requester.country ?? null,
      },
    };
  })

  // Approve a QR login. Called by the AUTHENTICATED device. Mints a fresh
  // session for the approving user and stashes it against the QR token.
  .post('/qr/:token/approve', async ({ params, headers, cookie, set }) => {
    const authHeader = headers.authorization ?? null;
    const cookieToken = cookie.auth_token?.value;
    const auth = await authenticateRequest(
      authHeader,
      typeof cookieToken === 'string' ? { auth_token: cookieToken } : {}
    );
    if (!auth.user) {
      set.status = 401;
      return { error: 'Not authenticated' };
    }

    const key = `qrlogin:${params.token}`;
    const entry = await cache.get<any>(key);
    if (!entry) {
      set.status = 404;
      return { error: 'This QR code has expired. Generate a new one.' };
    }
    if (entry.status === 'approved') {
      set.status = 409;
      return { error: 'This QR code was already used.' };
    }

    // Mint a fresh, independent session for the new device, recorded with
    // the requesting device's details (not the approver's).
    const requester = (entry.requester ?? {}) as Partial<QrRequester>;
    const { tokens } = await createSession(auth.user.id, {
      userAgent: requester.userAgent ?? undefined,
      ipAddress: requester.ip ?? undefined,
    });

    const ttl = Math.max(1, Math.ceil((entry.createdAt + 120000 - Date.now()) / 1000));
    await cache.set(key, {
      ...entry,
      status: 'approved',
      user: {
        id: auth.user.id,
        username: auth.user.username,
        displayName: auth.user.displayName ?? null,
        avatar: auth.user.avatar ?? null,
      },
      tokens: {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      },
    }, ttl);

    return { success: true };
  })

  // Reject a QR login from the authenticated device (user tapped "This wasn't me").
  // Signed-in users only, so nobody can cancel other people's codes in bulk.
  .post('/qr/:token/deny', async ({ params, headers, cookie, set }) => {
    const cookieToken = cookie.auth_token?.value;
    const auth = await authenticateRequest(
      headers.authorization ?? null,
      typeof cookieToken === 'string' ? { auth_token: cookieToken } : {}
    );
    if (!auth.user) {
      set.status = 401;
      return { error: 'Not authenticated' };
    }
    const key = `qrlogin:${params.token}`;
    const entry = await cache.get<{ status?: string }>(key);
    // An approved code is the waiting device's to collect; denying it now
    // would only strand the session that was already minted.
    if (entry && entry.status !== 'approved') await cache.del(key);
    return { success: true };
  })

  // Random background for the auth pages, proxied from serika-accounts.
  // We call the accounts service server-to-server so the SERIKA_ART_API_KEY
  // lives only on accounts.serika.dev and never has to be shared with SerikaCord.
  // The response shape matches serika.art's /api/v1/random ({ data: { url, tags, ... } }).
  .get('/random-bg', async ({ set }) => {
    try {
      const res = await fetch(`${config.ACCOUNTS_API_URL}/api/auth/random-bg`, {
        // Cache briefly at the CDN/edge; each visitor still rotates client-side
        // via the prefetch pipeline, this just avoids hammering accounts.
        headers: { accept: 'application/json' },
      });
      if (!res.ok) {
        set.status = 502;
        return { error: 'Failed to fetch background' };
      }
      return await res.json();
    } catch {
      set.status = 502;
      return { error: 'Failed to fetch background' };
    }
  })

  // Save current account to saved_accounts cookie
  .post('/save-account', async ({ headers, cookie, set }) => {
    const authHeader = headers.authorization;
    const cookieToken = cookie.auth_token?.value;
    const token = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7)
      : (typeof cookieToken === 'string' ? cookieToken : undefined);

    if (!token) {
      set.status = 401;
      return { error: 'Not authenticated' };
    }

    const user = await getLocalUserFromToken(token);
    if (!user) {
      set.status = 404;
      return { error: 'SerikaCord user not found' };
    }

    const email = getAccountEmail(user);

    // Parse existing saved_accounts cookie and upsert current account
    const savedAccounts = upsertSavedAccount(parseSavedAccounts(cookie.saved_accounts?.value as unknown), {
      email,
      username: user.username,
      displayName: user.displayName ?? undefined,
      avatar: user.avatar ?? undefined,
      token,
      refreshToken: typeof cookie.refresh_token?.value === 'string' ? cookie.refresh_token.value : undefined,
      savedAt: Date.now(),
    });

    set.headers['Set-Cookie'] = encodeSavedAccountsCookie(savedAccounts);

    return { success: true };
  })

  // Switch account - use saved token from saved_accounts cookie
  .post('/switch', async ({ body, cookie, set }) => {
    const { email } = body;

    // Preserve currently logged-in account first
    let savedAccounts = parseSavedAccounts(cookie.saved_accounts?.value as unknown);
    const currentToken = cookie.auth_token?.value;
    if (typeof currentToken === 'string' && currentToken) {
      const currentUser = await getLocalUserFromToken(currentToken);
      if (currentUser) {
        const email = getAccountEmail(currentUser);
        savedAccounts = upsertSavedAccount(savedAccounts, {
          email,
          username: currentUser.username,
          displayName: currentUser.displayName ?? undefined,
          avatar: currentUser.avatar ?? undefined,
          token: currentToken,
          refreshToken: typeof cookie.refresh_token?.value === 'string' ? cookie.refresh_token.value : undefined,
          savedAt: Date.now(),
        });
      }
    }

    const targetAccount = savedAccounts.find((a) => a.email.toLowerCase() === email.toLowerCase());
    if (!targetAccount || !targetAccount.token) {
      set.status = 404;
      return { error: 'Account not found or no saved token' };
    }

    // Set the new auth_token cookie and update saved_accounts
    setCookies(set, [
      `auth_token=${targetAccount.token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 60 * 60}`,
      targetAccount.refreshToken
        ? `refresh_token=${targetAccount.refreshToken}; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/refresh; Max-Age=${90 * 24 * 60 * 60}`
        : 'refresh_token=; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/refresh; Max-Age=0',
      encodeSavedAccountsCookie(savedAccounts),
    ]);

    return { success: true };
  }, {
    body: t.Object({
      email: t.String({ format: 'email' }),
    }),
  })

  // Saved accounts for the account switcher. The cookie is HttpOnly (it holds
  // bearer tokens), so the client reads this token-free list instead.
  .get('/saved-accounts', ({ cookie }) => {
    return { accounts: toPublicSavedAccounts(parseSavedAccounts(cookie.saved_accounts?.value as unknown)) };
  })

  // Forget one saved account on this browser.
  .post('/saved-accounts/remove', ({ body, cookie, set }) => {
    const savedAccounts = removeSavedAccount(parseSavedAccounts(cookie.saved_accounts?.value as unknown), { email: body.email });
    set.headers['Set-Cookie'] = encodeSavedAccountsCookie(savedAccounts);
    return { success: true, accounts: toPublicSavedAccounts(savedAccounts) };
  }, {
    body: t.Object({
      email: t.String({ maxLength: 320 }),
    }),
  })

  // Logout
  .post('/logout', async ({ headers, cookie, set }) => {
    const authHeader = headers.authorization;
    const cookieToken = cookie.auth_token?.value;
    const token = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7)
      : (typeof cookieToken === 'string' ? cookieToken : undefined);

    let savedAccounts = parseSavedAccounts(cookie.saved_accounts?.value as unknown);

    if (token) {
      // Who is logging out, so their entry (and token) leaves the switcher too.
      try {
        const current = await getLocalUserFromToken(token);
        if (current) {
          savedAccounts = removeSavedAccount(savedAccounts, { email: getAccountEmail(current), username: current.username });
        }
      } catch {
        // best-effort
      }
      // Drop any switcher entry holding this exact token as well.
      savedAccounts = savedAccounts.filter((a) => a.token !== token);

      try {
        const verification = await verifyToken(token);
        if (verification.valid && verification.payload) {
          if (verification.payload.sid) {
            // Local session token.
            await deleteSession(verification.payload.sid, verification.payload.sub);
          } else {
            // accounts.serika.dev token: revoke it there, then forget our
            // cached verification so it stops working right away.
            await accountsLogout(token).catch(() => {});
            await invalidateTokenVerifyCache(token);
          }
        }
      } catch (err) {
        console.error('Logout revoke error:', err);
      }
    }

    // Clear cookies — one Set-Cookie header each.
    setCookies(set, [...CLEAR_AUTH_COOKIES, encodeSavedAccountsCookie(savedAccounts)]);

    return { success: true };
  })

  // Refresh token - proxies to accounts.serika.dev
  .post('/refresh', async ({ cookie, set, headers }) => {
    const cookieValue = cookie.refresh_token?.value;
    const refreshToken = typeof cookieValue === 'string' ? cookieValue : undefined;

    if (!refreshToken) {
      set.status = 401;
      return { error: 'No refresh token provided' };
    }

    // A device logged out from Settings → Devices still holds its access
    // token: refuse to refresh it (this also revokes it at accounts).
    const currentAccess = cookie.auth_token?.value;
    if (typeof currentAccess === 'string' && currentAccess && await isLoggedOutAccountsToken(currentAccess).catch(() => false)) {
      setCookies(set, CLEAR_AUTH_COOKIES);
      set.status = 401;
      return { error: 'Session expired or invalid' };
    }

    try {
      const { ok, status, data } = await accountsRefresh(refreshToken);

      if (!ok) {
        set.status = status;
        return { error: data.error || 'Failed to refresh token' };
      }

      // Set new access token cookie
      if (data.tokens?.accessToken) {
        set.headers['Set-Cookie'] = `auth_token=${data.tokens.accessToken}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 60 * 60}`;
      }

      // Cookie only (see /login): returning the token would let any page script
      // turn the HttpOnly refresh cookie into a bearer token.
      return { success: true };
    } catch (error) {
      console.error('Refresh token proxy error:', error);
      set.status = 500;
      return { error: 'Failed to connect to authentication service' };
    }
  })

  // Verify email — accounts service owns verification; fall back to legacy
  // local tokens for accounts created before the accounts migration.
  .get('/verify/:token', async ({ params, set }) => {
    try {
      const { ok } = await accountsVerifyEmail(params.token);
      if (ok) {
        return { success: true, message: 'Email verified successfully' };
      }
    } catch (error) {
      console.error('Accounts verify proxy error:', error);
    }

    const result = await verifyEmail(params.token);
    if (!result.success) {
      set.status = 400;
      return { error: result.error };
    }
    return { success: true, message: 'Email verified successfully' };
  })

  // Resend verification email (handled by the accounts service)
  .post('/resend-verification', async ({ body, set, request }) => {
    const limited = await authRateLimit(set, [
      ['authEmail', `ip:${getClientIP(request)}`],
      ['authEmail', `email:${body.email.toLowerCase()}`],
    ]);
    if (limited) return limited;
    try {
      await accountsResendVerification(body.email);
    } catch (error) {
      console.error('Resend verification proxy error:', error);
    }
    // Always the same response to prevent email enumeration
    return {
      success: true,
      message: 'If an account exists, a verification email has been sent.',
    };
  }, {
    body: t.Object({
      email: t.String({ format: 'email' }),
    }),
  })

  // Request password reset — passwords live in the accounts service
  .post('/forgot-password', async ({ body, set, request }) => {
    const limited = await authRateLimit(set, [
      ['authEmail', `ip:${getClientIP(request)}`],
      ['authEmail', `email:${body.email.toLowerCase()}`],
    ]);
    if (limited) return limited;
    try {
      await accountsForgotPassword(body.email);
    } catch (error) {
      console.error('Forgot password proxy error:', error);
    }
    // Always return success to prevent email enumeration
    return {
      success: true,
      message: 'If an account exists with that email, a reset link has been sent.',
    };
  }, {
    body: t.Object({
      email: t.String({ format: 'email' }),
    }),
  })

  // Reset password — proxy to accounts first (source of truth for
  // credentials), fall back to legacy local reset tokens.
  .post('/reset-password', async ({ body, set, request }) => {
    const limited = await authRateLimit(set, [['passwordReset', getClientIP(request)]]);
    if (limited) return limited;
    try {
      const { ok } = await accountsResetPassword(body.token, body.password);
      if (ok) {
        return { success: true, message: 'Password reset successfully' };
      }
    } catch (error) {
      console.error('Reset password proxy error:', error);
    }

    const result = await resetPassword(body.token, body.password);
    if (!result.success) {
      set.status = 400;
      return { error: result.error };
    }
    return { success: true, message: 'Password reset successfully' };
  }, {
    body: t.Object({
      token: t.String(),
      password: t.String({ minLength: 8, maxLength: 128 }),
    }),
  })

  // Get current user (me)
  .get('/me', async ({ headers, cookie, set }) => {
    const cookieValue = cookie.auth_token?.value;
    const authTokenString = typeof cookieValue === 'string' ? cookieValue : '';
    
    const result = await authenticateRequest(
      headers.authorization || null,
      { auth_token: authTokenString }
    );

    if (!result.user) {
      set.status = 401;
      return { error: result.error || 'Not authenticated' };
    }

    return {
      user: {
        id: result.user.id,
        username: result.user.username,
        displayName: result.user.displayName,
        avatar: result.user.avatar,
        banner: result.user.banner,
        bio: result.user.bio,
        email: result.user.email,
        isPremium: result.user.isPremium,
        isVerified: result.user.isVerified,
        status: result.user.status,
        customStatus: result.user.customStatus,
        createdAt: result.user.createdAt,
      },
    };
  })

  // Discord OAuth - initiate
  .get('/discord', () => {
    // CSRF state: echoed back by Discord and compared with this cookie on the
    // callback, so nobody can complete a login flow into someone else's browser.
    const loginState = randomBytes(24).toString('hex');
    const params = new URLSearchParams({
      client_id: config.DISCORD_CLIENT_ID,
      redirect_uri: config.DISCORD_REDIRECT_URI,
      response_type: 'code',
      scope: 'identify email',
      state: loginState,
    });

    return oauthRedirect(
      `https://discord.com/api/oauth2/authorize?${params}`,
      `discord_login_state=${loginState}; HttpOnly; Secure; Path=/api/auth/discord; Max-Age=600; SameSite=Lax`,
    );
  })

  // Discord OAuth - callback (handles both login AND connection linking)
  .get('/discord/callback', async ({ query, set, headers, cookie }) => {
    const { code, error: discordError } = query;
    const base = config.FRONTEND_URL || config.API_BASE_URL;
    const redirectBase = `${base}/channels/me?openSettings=connections`;
    const cookies = cookie as Record<string, { value?: unknown }>;
    const connectionState = cookies.oauth2_state?.value;
    const isConnection = typeof connectionState === 'string'
      && (connectionState.startsWith('discord:') || connectionState.startsWith('discord%3A'));
    const clearLoginState = 'discord_login_state=; HttpOnly; Secure; Path=/api/auth/discord; Max-Age=0';

    if (discordError || !code) {
      // Check if this was a connection attempt
      if (isConnection) {
        const target = await consumeOAuthState('discord', connectionState);
        if (target?.serverId) return serverLinkRedirect(target.serverId, { error: 'denied' }, 'oauth2_state=; Path=/; Max-Age=0');
        return oauthRedirect(`${redirectBase}&error=discord_denied`, 'oauth2_state=; Path=/; Max-Age=0');
      }
      set.status = 400;
      return { error: discordError || 'No authorization code provided' };
    }

    // Resolve who this flow belongs to BEFORE spending the code.
    let connectionUserId: string | null = null;
    let linkServerId: string | null = null;
    if (isConnection) {
      const target = await consumeOAuthState('discord', connectionState, (query as Record<string, unknown>).state ?? '');
      if (!target) {
        return oauthRedirect(`${redirectBase}&error=discord_state_missing`, 'oauth2_state=; Path=/; Max-Age=0');
      }
      connectionUserId = target.userId;
      linkServerId = target.serverId;
      if (linkServerId) {
        const problem = await serverLinkProblem('discord', { userId: target.userId, serverId: linkServerId }, cookie);
        if (problem) return serverLinkRedirect(linkServerId, { error: problem }, 'oauth2_state=; Path=/; Max-Age=0');
      }
    } else {
      const expected = cookies.discord_login_state?.value;
      const got = (query as Record<string, unknown>).state;
      if (!secureEquals(got, expected)) {
        set.status = 400;
        set.headers['Set-Cookie'] = clearLoginState;
        return { error: 'Invalid or missing OAuth state' };
      }
    }

    try {
      // Exchange code for tokens
      const tokenResponse = await fetch('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: config.DISCORD_CLIENT_ID,
          client_secret: config.DISCORD_CLIENT_SECRET,
          grant_type: 'authorization_code',
          code: code as string,
          redirect_uri: config.DISCORD_REDIRECT_URI,
        }),
      });

      if (!tokenResponse.ok) {
        set.status = 400;
        return { error: 'Failed to exchange code for tokens' };
      }

      const tokens = await tokenResponse.json() as { access_token: string };

      // Get user info
      const userResponse = await fetch('https://discord.com/api/users/@me', {
        headers: {
          Authorization: `Bearer ${tokens.access_token}`,
        },
      });

      if (!userResponse.ok) {
        set.status = 400;
        return { error: 'Failed to get Discord user info' };
      }

      const discordUser = await userResponse.json() as {
        id: string;
        username: string;
        global_name?: string;
        email?: string;
        verified?: boolean;
        avatar?: string;
      };

      // ── CONNECTION request (oauth2_state cookie → user who started it) ──
      if (connectionUserId) {
        const userId = connectionUserId;
        const avatar = discordUser.avatar
          ? `https://cdn.discordapp.com/avatars/${discordUser.id}/${discordUser.avatar}.${discordUser.avatar.startsWith('a_') ? 'gif' : 'png'}`
          : undefined;

        // Linked for a server: saved on the server, never on the user's profile.
        if (linkServerId) {
          return finishServerLink('discord', { userId, serverId: linkServerId }, {
            accountId: discordUser.id,
            username: discordUser.username,
            displayName: discordUser.global_name || discordUser.username,
            avatar,
          }, cookie, 'oauth2_state=; Path=/; Max-Age=0');
        }

        // Upsert UserConnection
        const existingConn = await UserConnection.findOne({ userId, provider: 'discord' });
        if (existingConn) {
          await UserConnection.updateById(existingConn.id, {
            accountId: discordUser.id,
            username: discordUser.username,
            displayName: discordUser.global_name || discordUser.username,
            avatar,
            metadata: { accessToken: tokens.access_token, [OAUTH_VERIFIED_KEY]: true },
          });
        } else {
          await UserConnection.create({
            userId,
            provider: 'discord',
            accountId: discordUser.id,
            username: discordUser.username,
            displayName: discordUser.global_name || discordUser.username,
            avatar,
            metadata: { accessToken: tokens.access_token, [OAUTH_VERIFIED_KEY]: true },
          });
        }

        // Also link discordId on the user model if not already set
        const serikaUser = await User.findById(userId);
        if (serikaUser && !serikaUser.discordId) {
          await User.updateById(userId, {
            discordId: discordUser.id,
            discordUsername: discordUser.username,
          });
        }

        return oauthRedirect(`${redirectBase}&success=discord`, 'oauth2_state=; Path=/; Max-Age=0');
      }

      // ── Otherwise, treat as LOGIN ──
      // Handle OAuth login/registration
      const result = await handleDiscordOAuth(discordUser, {
        userAgent: headers['user-agent'],
        ipAddress: headers['x-forwarded-for'] || headers['x-real-ip'],
      });

      if (result.error || !result.tokens) {
        set.status = 400;
        set.headers['Set-Cookie'] = clearLoginState;
        return { error: result.error || 'Authentication failed' };
      }

      // Set cookies
      const authCookies = [
        `auth_token=${result.tokens.accessToken}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 60 * 60}`,
        `refresh_token=${result.tokens.refreshToken}; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/refresh; Max-Age=${90 * 24 * 60 * 60}`,
        clearLoginState,
      ];
      setCookies(set, authCookies);

      // Redirect to app (or return JSON for API clients)
      if (headers.accept?.includes('text/html')) {
        return oauthRedirect('/', authCookies);
      }

      return {
        success: true,
        isNew: result.isNew,
        user: {
          id: result.user!.id,
          username: result.user!.username,
          displayName: result.user!.displayName,
          avatar: result.user!.avatar,
        },
      };
    } catch (err) {
      console.error('Discord OAuth error:', err);
      set.status = 500;
      return { error: 'OAuth authentication failed' };
    }
  }, {
    query: t.Object({
      code: t.Optional(t.String()),
      state: t.Optional(t.String()),
      error: t.Optional(t.String()),
    }, { additionalProperties: true }),
  })

  // ── OAuth provider routes (Last.fm + generic OAuth2) ───────────────────────
  // Last.fm uses a custom flow; other providers (GitHub, Spotify, etc.) use
  // standard OAuth2. Both are handled under /:provider/initiate and
  // /:provider/callback to avoid route conflicts between static and dynamic
  // paths in Elysia.

  .get('/:provider/initiate', async ({ params, query, headers, cookie }) => {
    const provider = params.provider;
    const base = config.FRONTEND_URL || config.API_BASE_URL;

    // Authenticate user
    const authHeader = headers.authorization ?? null;
    const authToken = cookie.auth_token?.value;
    const cookies: Record<string, string> = {};
    if (typeof authToken === 'string' && authToken) {
      cookies.auth_token = authToken;
    }
    const { user } = await authenticateRequest(authHeader, cookies);

    // Server link (Server Settings → Server Connections → Link account): the
    // one-time ticket from POST /servers/:id/owned-connections/link names the
    // server; it must belong to this signed-in owner.
    const linkTicket = (query as Record<string, unknown> | undefined)?.link;
    let linkServerId: string | null = null;
    if (linkTicket !== undefined) {
      const { consumeServerLinkTicket } = await import('../services/serverOwnedConnections');
      const target = await consumeServerLinkTicket(linkTicket);
      if (!target) return oauthRedirect(`${base}/channels/me?openSettings=connections&error=link_expired`);
      const server = await Server.findById(target.serverId).catch(() => null);
      const verdict = checkServerLinkTarget(target, { provider, authUserId: user?.id, serverOwnerId: server?.ownerId });
      if (verdict !== 'ok') return serverLinkRedirect(target.serverId, { error: verdict });
      linkServerId = target.serverId;
    }
    const fail = (code: string) => linkServerId
      ? serverLinkRedirect(linkServerId, { error: code })
      : oauthRedirect(`${base}/channels/me?openSettings=connections&error=${code}`);

    if (!user) {
      return fail('unauthorized');
    }

    // Check if connections are enabled
    const platformSettings = await getPlatformSettings();
    if (platformSettings.connectionsEnabled === false) {
      return fail('connections_disabled');
    }

    if (platformSettings.disabledProviders?.includes(provider)) {
      return fail('provider_disabled');
    }

    const userId = user.id;

    // ── Last.fm initiate ────────────────────────────────────────────────────
    if (provider === 'lastfm') {
      const apiKey = config.LASTFM_API_KEY;
      if (!apiKey) {
        return fail('lastfm_not_configured');
      }

      const lastfmState = await createOAuthState('lastfm', userId, linkServerId ?? undefined);
      const stateCookie = `lastfm_state=${encodeURIComponent(lastfmState)}; HttpOnly; Secure; Path=/; Max-Age=600; SameSite=Lax`;
      const callbackUrl = encodeURIComponent(`${base}/api/auth/lastfm/callback`);
      return oauthRedirect(`https://www.last.fm/api/auth/?api_key=${apiKey}&cb=${callbackUrl}`, stateCookie);
    }

    // ── Generic OAuth2 initiate ─────────────────────────────────────────────
    const prov = OAUTH2_PROVIDERS[provider];
    if (!prov || !prov.clientId) {
      return fail(`${provider}_not_configured`);
    }

    const state = await createOAuthState(provider, userId, linkServerId ?? undefined);
    const stateCookie = `oauth2_state=${encodeURIComponent(state)}; HttpOnly; Secure; Path=/; Max-Age=600; SameSite=Lax`;
    const callbackUrl = encodeURIComponent(`${base}/api/auth/${provider}/callback`);
    // The nonce also goes to the provider as `state`; the callback requires it
    // back, so a code from someone else's flow can't be replayed into ours.
    const authUrl = prov.getAuthUrl(prov.clientId, callbackUrl, prov.scopes, parseOAuthStateCookie(state, provider) ?? '');
    return oauthRedirect(authUrl, stateCookie);
  })

  .get('/:provider/callback', async ({ params, query, cookie }) => {
    const provider = params.provider;
    const redirectBase = `${config.FRONTEND_URL || config.API_BASE_URL}/channels/me?openSettings=connections`;

    // ── Last.fm callback ─────────────────────────────────────────────────────
    if (provider === 'lastfm') {
      const { token } = query as { token?: string };

      const target = await consumeOAuthState('lastfm', (cookie as Record<string, { value?: unknown }>).lastfm_state?.value);
      const clearLastfm = 'lastfm_state=; Path=/; Max-Age=0';
      if (target?.serverId && !token) {
        return serverLinkRedirect(target.serverId, { error: 'denied' }, clearLastfm);
      }
      if (!token) {
        return oauthRedirect(`${redirectBase}&error=lastfm_denied`);
      }
      if (!target) {
        return oauthRedirect(`${redirectBase}&error=lastfm_state_missing`);
      }
      const userId = target.userId;
      if (target.serverId) {
        const problem = await serverLinkProblem('lastfm', { userId, serverId: target.serverId }, cookie);
        if (problem) return serverLinkRedirect(target.serverId, { error: problem }, clearLastfm);
      }

      const apiKey = config.LASTFM_API_KEY;
      const secret = config.LASTFM_API_SECRET;
      if (!apiKey || !secret) {
        return connectionFail(redirectBase, 'lastfm_not_configured', target, clearLastfm);
      }

      try {
        const params: Record<string, string> = {
          api_key: apiKey,
          method: 'auth.getSession',
          token,
        };
        const sigStr =
          Object.keys(params)
            .sort()
            .map((k) => `${k}${params[k]}`)
            .join('') + secret;
        const apiSig = createHash('md5').update(sigStr, 'utf8').digest('hex');

        const url = new URL('https://ws.audioscrobbler.com/2.0/');
        url.searchParams.set('method', 'auth.getSession');
        url.searchParams.set('api_key', apiKey);
        url.searchParams.set('token', token);
        url.searchParams.set('api_sig', apiSig);
        url.searchParams.set('format', 'json');

        const resp = await fetch(url.toString());
        const data = await resp.json() as { error?: string; session?: { name: string; key: string } };

        if (data.error || !data.session) {
          return connectionFail(redirectBase, 'lastfm_session_failed', target, clearLastfm);
        }

        const lfmUsername: string = data.session.name;
        const sessionKey: string = data.session.key;

        const infoUrl = new URL('https://ws.audioscrobbler.com/2.0/');
        infoUrl.searchParams.set('method', 'user.getInfo');
        infoUrl.searchParams.set('user', lfmUsername);
        infoUrl.searchParams.set('api_key', apiKey);
        infoUrl.searchParams.set('format', 'json');
        const infoResp = await fetch(infoUrl.toString());
        const infoData = await infoResp.json() as { user?: { image?: Array<{ size?: string; '#text'?: string }> } };
        const avatar: string | undefined = infoData.user?.image?.find((img) => img.size === 'large')?.['#text'] || undefined;

        // Linked for a server: only the identity is kept (no session key).
        if (target.serverId) {
          return finishServerLink('lastfm', { userId, serverId: target.serverId }, {
            accountId: lfmUsername,
            username: lfmUsername,
            displayName: lfmUsername,
            avatar,
          }, cookie, clearLastfm);
        }

        const existingConn = await UserConnection.findOne({ userId, provider: 'lastfm' });
        if (existingConn) {
          await UserConnection.updateById(existingConn.id, {
            accountId: lfmUsername,
            username: lfmUsername,
            displayName: lfmUsername,
            avatar,
            metadata: { sessionKey, [OAUTH_VERIFIED_KEY]: true },
          });
        } else {
          await UserConnection.create({
            userId,
            provider: 'lastfm',
            accountId: lfmUsername,
            username: lfmUsername,
            displayName: lfmUsername,
            avatar,
            metadata: { sessionKey, [OAUTH_VERIFIED_KEY]: true },
          });
        }

        return oauthRedirect(`${redirectBase}&success=lastfm`, 'lastfm_state=; Path=/; Max-Age=0');
      } catch (err) {
        console.error('Last.fm callback error:', err);
        return connectionFail(redirectBase, 'lastfm_error', target, clearLastfm);
      }
    }

    // ── Generic OAuth2 / Steam callback ──────────────────────────────────────

    // Steam uses OpenID — extract SteamID from openid.identity
    if (provider === 'steam') {
      const prov = OAUTH2_PROVIDERS.steam;
      if (!prov.clientId) {
        return oauthRedirect(`${redirectBase}&error=steam_not_configured`);
      }
      const q = query as Record<string, unknown>;
      const target = await consumeOAuthState('steam', (cookie as Record<string, { value?: unknown }>).oauth2_state?.value);
      const clearState = 'oauth2_state=; Path=/; Max-Age=0';
      if (!q['openid.identity'] || q['openid.mode'] !== 'id_res') {
        if (target?.serverId) return serverLinkRedirect(target.serverId, { error: 'denied' }, clearState);
        return oauthRedirect(`${redirectBase}&error=steam_denied`);
      }
      if (!target) {
        return oauthRedirect(`${redirectBase}&error=steam_state_missing`);
      }
      const userId = target.userId;
      if (target.serverId) {
        const problem = await serverLinkProblem('steam', { userId, serverId: target.serverId }, cookie);
        if (problem) return serverLinkRedirect(target.serverId, { error: problem }, clearState);
      }
      // The query string is attacker-controlled: check the assertion's shape,
      // then have Steam confirm its signature before trusting the SteamID.
      const steamReturnTo = `${config.FRONTEND_URL || config.API_BASE_URL}/api/auth/steam/callback`;
      const assertion = checkSteamAssertion(q, steamReturnTo);
      if ('error' in assertion) {
        return connectionFail(redirectBase, 'steam_session_failed', target, clearState);
      }
      const steamId = assertion.steamId;
      try {
        const verifyResp = await fetch(STEAM_OPENID_ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: buildSteamCheckAuthBody(q),
          signal: AbortSignal.timeout(10_000),
        });
        if (!verifyResp.ok || !isSteamCheckAuthValid(await verifyResp.text())) {
          return connectionFail(redirectBase, 'steam_session_failed', target, clearState);
        }
      } catch (err) {
        console.error('Steam OpenID verification error:', err);
        return connectionFail(redirectBase, 'steam_error', target, clearState);
      }
      try {
        const userInfo = await prov.fetchUser(steamId);
        if (target.serverId) {
          return finishServerLink('steam', { userId, serverId: target.serverId }, {
            accountId: userInfo.accountId,
            username: userInfo.username || userInfo.accountId,
            displayName: userInfo.displayName || userInfo.username || userInfo.accountId,
            avatar: userInfo.avatar,
          }, cookie, clearState);
        }
        const existingConn = await UserConnection.findOne({ userId, provider: 'steam' });
        if (existingConn) {
          await UserConnection.updateById(existingConn.id, {
            accountId: userInfo.accountId,
            username: userInfo.username || userInfo.accountId,
            displayName: userInfo.displayName || userInfo.username || userInfo.accountId,
            avatar: userInfo.avatar,
            metadata: { steamId, [OAUTH_VERIFIED_KEY]: true },
          });
        } else {
          await UserConnection.create({
            userId,
            provider: 'steam',
            accountId: userInfo.accountId,
            username: userInfo.username || userInfo.accountId,
            displayName: userInfo.displayName || userInfo.username || userInfo.accountId,
            avatar: userInfo.avatar,
            metadata: { steamId, [OAUTH_VERIFIED_KEY]: true },
          });
        }
        return oauthRedirect(`${redirectBase}&success=steam`, 'oauth2_state=; Path=/; Max-Age=0');
      } catch (err) {
        console.error('Steam callback error:', err);
        return connectionFail(redirectBase, 'steam_error', target, clearState);
      }
    }

    const code = (query as Record<string, string>).code as string | undefined;

    // A callback with a code must echo our state; a denial (no code) needn't.
    const target = await consumeOAuthState(
      provider,
      (cookie as Record<string, { value?: unknown }>).oauth2_state?.value,
      code ? ((query as Record<string, unknown>).state ?? '') : undefined,
    );
    const clearState = 'oauth2_state=; Path=/; Max-Age=0';
    if (!code) {
      if (target?.serverId) return serverLinkRedirect(target.serverId, { error: 'denied' }, clearState);
      return oauthRedirect(`${redirectBase}&error=${provider}_denied`);
    }
    if (!target) {
      return oauthRedirect(`${redirectBase}&error=${provider}_state_missing`);
    }
    const userId = target.userId;
    if (target.serverId) {
      const problem = await serverLinkProblem(provider, { userId, serverId: target.serverId }, cookie);
      if (problem) return serverLinkRedirect(target.serverId, { error: problem }, clearState);
    }

    const prov = OAUTH2_PROVIDERS[provider];
    if (!prov || !prov.clientId || !prov.clientSecret) {
      return connectionFail(redirectBase, `${provider}_not_configured`, target, clearState);
    }

    const callbackUrl = `${config.FRONTEND_URL || config.API_BASE_URL}/api/auth/${provider}/callback`;

    try {
      // Exchange code for access token
      const tokenResp = await prov.exchangeCode(prov.clientId, prov.clientSecret, code, callbackUrl);
      if (!tokenResp.access_token) {
        return connectionFail(redirectBase, `${provider}_session_failed`, target, clearState);
      }

      // Fetch user info
      const userInfo = await prov.fetchUser(tokenResp.access_token);
      if (!userInfo.accountId) {
        if (target.serverId) return serverLinkRedirect(target.serverId, { error: 'session_failed' }, clearState);
        return oauthRedirect(`${redirectBase}&error=${provider}_session_failed`);
      }

      // Linked for a server: only the identity is kept, the access token is dropped.
      if (target.serverId) {
        return finishServerLink(provider, { userId, serverId: target.serverId }, {
          accountId: userInfo.accountId,
          username: userInfo.username || userInfo.accountId,
          displayName: userInfo.displayName || userInfo.username || userInfo.accountId,
          avatar: userInfo.avatar,
        }, cookie, clearState);
      }

      // Upsert connection
      const existingConn = await UserConnection.findOne({ userId, provider });
      if (existingConn) {
        await UserConnection.updateById(existingConn.id, {
          accountId: userInfo.accountId,
          username: userInfo.username || userInfo.accountId,
          displayName: userInfo.displayName || userInfo.username || userInfo.accountId,
          avatar: userInfo.avatar,
          metadata: { accessToken: tokenResp.access_token, refreshToken: tokenResp.refreshToken, [OAUTH_VERIFIED_KEY]: true },
        });
      } else {
        await UserConnection.create({
          userId,
          provider: provider as 'discord' | 'twitch' | 'youtube' | 'github' | 'spotify' | 'website' | 'lastfm' | 'steam' | 'xbox' | 'psn' | 'roblox' | 'twitter' | 'instagram' | 'battlenet',
          accountId: userInfo.accountId,
          username: userInfo.username || userInfo.accountId,
          displayName: userInfo.displayName || userInfo.username || userInfo.accountId,
          avatar: userInfo.avatar,
          metadata: { accessToken: tokenResp.access_token, refreshToken: tokenResp.refreshToken, [OAUTH_VERIFIED_KEY]: true },
        });
      }

      return oauthRedirect(`${redirectBase}&success=${provider}`, 'oauth2_state=; Path=/; Max-Age=0');
    } catch (err) {
      console.error(`${provider} callback error:`, err);
      return connectionFail(redirectBase, `${provider}_error`, target, clearState);
    }
  }, {
    query: t.Object({
      token: t.Optional(t.String()),
      code: t.Optional(t.String()),
      state: t.Optional(t.String()),
      error: t.Optional(t.String()),
      ['openid.identity']: t.Optional(t.String()),
      ['openid.mode']: t.Optional(t.String()),
      ['openid.ns']: t.Optional(t.String()),
      ['openid.op_endpoint']: t.Optional(t.String()),
      ['openid.return_to']: t.Optional(t.String()),
      ['openid.signed']: t.Optional(t.String()),
      ['openid.sig']: t.Optional(t.String()),
      ['openid.claimed_id']: t.Optional(t.String()),
    }, { additionalProperties: true }),
  });
