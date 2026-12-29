// SerikaCord Configuration
// Bun automatically loads .env files

export const config = {
  // Server
  PORT: process.env.PORT || 3000,
  NODE_ENV: process.env.NODE_ENV || 'development',
  
  // Accounts API (external auth service)
  ACCOUNTS_API_URL: process.env.ACCOUNTS_URL || 'https://accounts.serika.dev',
  ACCOUNTS_SERVICE_KEY: process.env.AUTH_INTERNAL_KEY || process.env.AUTH_SERVICE_INTERNAL_KEY || 'serika-internal-auth-key-change-in-production',
  // Toka (toka.serika.dev), for approved bots (/api/v10/toka/*). TOKA_URL=off turns it off.
  TOKA_URL: process.env.TOKA_URL === 'off' ? '' : (process.env.TOKA_URL || 'https://toka.serika.dev').replace(/\/+$/, ''),
  // Browser-facing accounts origin for the sign-in hand-off ("Sign in with
  // passkey"). Separate from ACCOUNTS_URL, which may be an internal address.
  ACCOUNTS_PUBLIC_URL: process.env.ACCOUNTS_PUBLIC_URL || 'https://accounts.serika.dev',
  // Hand-off callback registered for product "serikacord" in the accounts
  // app's HANDOFF_CLIENTS. Default: FRONTEND_URL + /api/auth/accounts/callback
  // (https://serika.chat/... when FRONTEND_URL is unset).
  ACCOUNTS_HANDOFF_CALLBACK_URL: process.env.ACCOUNTS_HANDOFF_CALLBACK_URL || '',

  // SerikaMoe (streaming) — live "now watching" presence source
  SERIKA_MOE_URL: process.env.SERIKA_MOE_URL || 'https://serika.moe',
  SERIKA_MOE_SERVICE_KEY: process.env.SERIKA_MOE_SERVICE_KEY || process.env.SERIKA_SERVICE_KEY || '',

  // Serika staff directory: serika.moe decides who is SerikaCord staff
  // (src/lib/staff/directory.ts). Unset key = the local staff settings apply.
  SERIKA_STAFF_KEY: process.env.SERIKA_STAFF_KEY || '',
  SERIKA_STAFF_URL: process.env.SERIKA_STAFF_URL || '',

  // Serika Wishlist — public wishlists shown in the profile Wishlist widget.
  SERIKA_WISHLIST_URL: (process.env.NEXT_PUBLIC_SERIKA_WISHLIST_URL || 'https://wish.serika.dev').replace(/\/+$/, ''),

  // Last.fm — API key + shared secret for OAuth token exchange
  LASTFM_API_KEY: process.env.LASTFM_API_KEY || '',
  LASTFM_API_SECRET: process.env.LASTFM_API_SECRET || '',

  // Twitch — used for IGDB game metadata (IGDB auths via Twitch app tokens).
  TWITCH_CLIENT_ID: process.env.TWITCH_CLIENT_ID || '',
  TWITCH_CLIENT_SECRET: process.env.TWITCH_CLIENT_SECRET || '',

  // Mobile push (Firebase Cloud Messaging HTTP v1). A Firebase service-account
  // key as raw JSON or base64-encoded JSON. Unset = pushes are skipped.
  FCM_SERVICE_ACCOUNT_JSON: process.env.FCM_SERVICE_ACCOUNT_JSON || '',

  // PhotoDNA Cloud Service (CSAM hash matching on image uploads). The
  // secondary key is used when the primary is rejected or rate limited.
  // Unset = PhotoDNA scanning is skipped (scam-image hashes still run).
  PHOTODNA_KEY: process.env.PHOTODNA_KEY || '',
  PHOTODNA_KEY_SECONDARY: process.env.PHOTODNA_KEY_SECONDARY || '',

  // Public frontend base URL (used for OAuth redirects back to the UI)
  FRONTEND_URL: process.env.FRONTEND_URL || process.env.NEXT_PUBLIC_APP_URL || '',

  // Activities (Embedded App SDK, CORD-92): the separate registrable domain each
  // app is proxied at as <client_id>.<domain> (docs/architecture/activities.md).
  // Unset = the Activities proxy and launcher stay off.
  ACTIVITIES_DOMAIN: (process.env.ACTIVITIES_DOMAIN || '').trim().toLowerCase().replace(/^\.+|\.+$/g, ''),
  
  // Database (PostgreSQL)
  POSTGRES_URI: process.env.POSTGRES_URI || 'postgres://localhost:5432/serikacord',
  POSTGRES_MAX_POOL_SIZE: process.env.POSTGRES_MAX_POOL_SIZE ? parseInt(process.env.POSTGRES_MAX_POOL_SIZE, 10) : undefined,

  // Redis
  REDIS_URL: process.env.REDIS_URL || 'redis://localhost:6379',

  // WebRTC ICE servers for voice/video. STUN alone only works when at least one
  // peer has a permissive NAT; a TURN relay is required for the common case of
  // two peers on different networks / symmetric NATs.
  //
  // Two ways to provide TURN:
  //  1. Self-hosted coturn: set TURN_URL / TURN_USERNAME / TURN_PASSWORD.
  //  2. Cloudflare Realtime TURN: set TURN_WORKER_URL to a Worker that mints
  //     short-lived credentials from the Cloudflare TURN API. The Worker returns
  //     { iceServers: [{ urls, username, credential }] } which we pass through.
  // If both are set, the Worker takes priority (it generates fresh creds per join).
  TURN_WORKER_URL: process.env.TURN_WORKER_URL || '',
  TURN_URL: process.env.TURN_URL || '',
  TURN_USERNAME: process.env.TURN_USERNAME || '',
  TURN_PASSWORD: process.env.TURN_PASSWORD || '',
  STUN_URLS: process.env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302',

  // Cloudflare Realtime SFU for server voice / stage channels
  // (docs/architecture/voice-sfu.md). The token is a bearer secret: only the
  // server calls the Realtime API. VOICE_SFU=1 switches channel rooms over;
  // DM / group calls always stay peer-to-peer (end-to-end encrypted).
  CF_REALTIME_APP_ID: process.env.CF_REALTIME_APP_ID || '',
  CF_REALTIME_APP_TOKEN: process.env.CF_REALTIME_APP_TOKEN || '',
  VOICE_SFU: process.env.VOICE_SFU === '1',
  // Rollout / testing: only these channel ids use the SFU (comma separated),
  // even without VOICE_SFU. Canary and production share voice rooms over
  // Redis, so a room must use the same transport on both.
  VOICE_SFU_CHANNELS: (process.env.VOICE_SFU_CHANNELS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  // Bot voice (Discord voice protocol): the voice WebSocket host (proxied
  // like every other name), and where bots send UDP media. Cloudflare's proxy
  // doesn't carry UDP, so VOICE_UDP_HOST must be an address that reaches the
  // UDP port without revealing the origin (a playit.gg UDP tunnel); bot voice
  // stays off (endpoint null) until it is set. VOICE_UDP_PORT is the port this
  // process binds; VOICE_UDP_PUBLIC_PORT is the one bots are told to use (the
  // tunnel's public port), defaulting to the bind port.
  VOICE_PUBLIC_HOST: process.env.VOICE_PUBLIC_HOST || '',
  VOICE_UDP_HOST: process.env.VOICE_UDP_HOST || '',
  VOICE_UDP_PORT: Number(process.env.VOICE_UDP_PORT || 0),
  VOICE_UDP_PUBLIC_PORT: Number(process.env.VOICE_UDP_PUBLIC_PORT || process.env.VOICE_UDP_PORT || 0),
  // The UDP relay (scripts/voice-udp-relay.ts) that owns the host UDP port
  // so the app can be deployed without downtime: "host:port" to announce this
  // instance to, and the shared secret.
  VOICE_UDP_RELAY: process.env.VOICE_UDP_RELAY || '',
  VOICE_UDP_RELAY_SECRET: process.env.VOICE_UDP_RELAY_SECRET || '',

  // JWT
  JWT_SECRET: process.env.JWT_SECRET || 'serikacord-super-secret-jwt-key-change-in-production',
  JWT_EXPIRES_IN: '30d',
  JWT_REFRESH_EXPIRES_IN: '90d',
  
  // Email (AWS SES)
  EMAIL_HOST: process.env.AWS_EMAIL_ENDPOINT || 'email-smtp.us-east-1.amazonaws.com',
  EMAIL_PORT: parseInt(process.env.AWS_EMAIL_SMTP_PORT || '587'),
  EMAIL_USER: process.env.AWS_EMAIL_SMTP_USERNAME || '',
  EMAIL_PASS: process.env.AWS_EMAIL_PASS || '',
  EMAIL_FROM: process.env.EMAIL_FROM || 'SerikaCord <noreply@serika.email>',
  
  // Discord OAuth
  DISCORD_CLIENT_ID: process.env.DISCORD_CLIENT_ID || '',
  DISCORD_CLIENT_SECRET: process.env.DISCORD_CLIENT_SECRET || '',
  DISCORD_REDIRECT_URI: process.env.DISCORD_REDIRECT_URI || 'http://localhost:3000/api/auth/discord/callback',
  
  // Stripe
  STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY || '',
  
  // Backblaze B2
  B2_KEY_ID: process.env.B2_KEY_ID || '',
  B2_APPLICATION_KEY: process.env.B2_APPLICATION_KEY || '',
  B2_BUCKET_NAME: process.env.B2_BUCKET_NAME || 'serikacord-media',
  B2_BUCKET_ID: process.env.B2_BUCKET_ID || '',
  B2_ENDPOINT: process.env.B2_ENDPOINT || 's3.eu-central-003.backblazeb2.com',
  B2_REGION: 'eu-central-003',
  
  // CDN — Backblaze B2 bucket fronted by Cloudflare/CDN at cdn.serika.chat.
  // The CDN maps to the bucket root, so keys are appended directly (no /file/<bucket> prefix).
  CDN_URL: process.env.CDN_URL || 'https://cdn.serika.chat',
  
  // Security
  RATE_LIMIT_MAX: parseInt(process.env.RATE_LIMIT_MAX || '100'),
  RATE_LIMIT_WINDOW: parseInt(process.env.RATE_LIMIT_WINDOW || '60000'), // 1 minute
  
  // CORS
  ALLOWED_ORIGINS: (process.env.ALLOWED_ORIGINS || 'http://localhost:3000,https://serika.dev,https://serika.chat,https://api.serika.chat,https://serika.cc').split(','),
  
  // File upload limits
  MAX_FILE_SIZE: parseInt(process.env.MAX_FILE_SIZE || '524288000'), // 500MB default (free)
  MAX_FILE_SIZE_PREMIUM: parseInt(process.env.MAX_FILE_SIZE_PREMIUM || '2147483648'), // 2GB (Serika+)
  MAX_AVATAR_SIZE: parseInt(process.env.MAX_AVATAR_SIZE || '5242880'), // 5MB
  MAX_BANNER_SIZE: parseInt(process.env.MAX_BANNER_SIZE || '10485760'), // 10MB
  ALLOWED_IMAGE_TYPES: ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'image/svg+xml'] as const,
  ALLOWED_FILE_TYPES: [
    // Images
    'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'image/svg+xml',
    // Audio
    'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/x-wav', 'audio/flac', 'audio/aac', 'audio/mp4', 'audio/x-m4a', 'audio/webm',
    // Video
    'video/mp4', 'video/webm', 'video/ogg', 'video/quicktime', 'video/x-matroska',
    // Documents
    'application/pdf', 'text/plain', 'text/csv', 'text/markdown', 'application/json', 'application/rtf',
    'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.oasis.opendocument.text', 'application/vnd.oasis.opendocument.spreadsheet',
    'application/vnd.oasis.opendocument.presentation',
    // Archives
    'application/zip', 'application/gzip', 'application/x-tar',
    // Fonts
    'font/woff', 'font/woff2', 'font/ttf', 'font/otf',
  ] as const,
  
  // Message limits
  MAX_MESSAGE_LENGTH: parseInt(process.env.MAX_MESSAGE_LENGTH || '4000'),
  MAX_MESSAGES_PER_FETCH: parseInt(process.env.MAX_MESSAGES_PER_FETCH || '100'),
  
  // Bot Gateway (standalone Bun WebSocket process — see scripts/gateway.ts)
  GATEWAY_PORT: parseInt(process.env.GATEWAY_PORT || '3001'),
  // Public wss:// URL bots connect to (behind nginx). Falls back to the loopback port in dev.
  GATEWAY_URL: process.env.GATEWAY_URL || 'wss://api.serika.chat/api/v10/gateway',
  // Base URL bots use for REST + the domain returned in webhook/link payloads.
  API_BASE_URL: process.env.API_BASE_URL || 'https://api.serika.chat',

  // Server limits
  MAX_SERVERS_PER_USER: parseInt(process.env.MAX_SERVERS_PER_USER || '100'),
  MAX_CHANNELS_PER_SERVER: parseInt(process.env.MAX_CHANNELS_PER_SERVER || '500'),
  MAX_ROLES_PER_SERVER: parseInt(process.env.MAX_ROLES_PER_SERVER || '250'),
  MAX_MEMBERS_PER_SERVER: parseInt(process.env.MAX_MEMBERS_PER_SERVER || '250000'),

  // Feature flags
  FEATURE_FLAGS: {
    realtime_ws_enabled: (process.env.FEATURE_REALTIME_WS_ENABLED || 'true') === 'true',
    settings_v2_enabled: (process.env.FEATURE_SETTINGS_V2_ENABLED || 'true') === 'true',
    voice_video_enabled: (process.env.FEATURE_VOICE_VIDEO_ENABLED || 'false') === 'true',
  },
} as const;

export type Config = typeof config;

// Secrets still on their public defaults. Not fatal (production currently runs
// without JWT_SECRET, and local tokens are only trusted together with their
// Redis session, see services/auth.ts verifyToken), but loud: anyone can sign
// a JWT with a known secret, and a known service key opens /api/internal/*
// (refused while it is the default).
if (config.NODE_ENV === 'production' && typeof window === 'undefined') {
  const g = globalThis as typeof globalThis & { __serikaSecretWarned?: boolean };
  if (!g.__serikaSecretWarned) {
    g.__serikaSecretWarned = true;
    if (!process.env.JWT_SECRET || config.JWT_SECRET === 'serikacord-super-secret-jwt-key-change-in-production') {
      console.error('[SECURITY] JWT_SECRET is not set: local tokens are signed with the public default secret. Set JWT_SECRET (a long random value) in the environment.');
    }
    if (!process.env.AUTH_INTERNAL_KEY && !process.env.AUTH_SERVICE_INTERNAL_KEY) {
      console.error('[SECURITY] AUTH_INTERNAL_KEY is not set: the accounts service key is the public default and /api/internal/* is disabled. Set AUTH_INTERNAL_KEY.');
    }
  }
}
