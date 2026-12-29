import { Elysia, t } from 'elysia';
import { authenticateRequest } from '@/lib/services/auth';
import { Application, DeveloperTeam, AppWebhook, AppEmoji, User, WidgetConfig, type ITeamMember, type IApplication } from '@/lib/models';
import * as crypto from 'crypto';
import { config } from '@/lib/config';
import { storage, ContentBlockedError, UploadRejectedError } from '@/lib/services/storage';
import { checkImageUploadFor, imageTooLargeMessageFor, imageUploadCeiling } from '@/lib/media/imageUploadLimits';
import { checkImageUpload, imageTooLargeMessage, type BotImageType } from '@/lib/botapi/imageData';
import { checkRateLimit, getClientIP } from '@/lib/security';
import { adjustServerMemberCount } from '@/lib/services/serverMembership';
import { resolveRedirectUri, appendQuery, parsePermissionsParam, clampBotPermissions, permissionNumberingOf } from '@/lib/oauth/authorize';
import { allowedPrivilegedIntents, INTENT, toStoredIntents } from '@/lib/gateway/intents';
import {
  directoryState, isAppCategory, isOwnerListed, listingProblems, showsVerified, validateGeneralAppPatch, validateListingPatch,
  verificationRequirements, verificationCooldownEndsAt, VERIFICATION_PLAYER_THRESHOLD, VERIFICATION_SERVER_THRESHOLD,
} from '@/lib/appDirectory/listing';
import { APP_ASSET_CATEGORY, isOwnedAppAssetUrl, isOwnedBotImageUrl, parseTeamIconPatch, type AppAssetKind } from '@/lib/appDirectory/assets';

// All supported OAuth2 scopes
export const VALID_OAUTH_SCOPES: ReadonlySet<string> = new Set([
  'identify',
  'email',
  'connections',
  'guilds',
  'guilds.join',
  'guilds.members.read',
  // Lets the app's bot add the user to a group DM (PUT /channels/{id}/recipients/{user_id}).
  'gdm.join',
  'messages.read',
  'rpc',
  'rpc.notifications.read',
  'rpc.voice.read',
  'rpc.video.write',
  'rpc.screenshare.write',
  'bot',
  'applications.commands',
  'applications.commands.update',
  'applications.commands.permissions.update',
  'applications.entitlements',
  'applications.store.update',
  'webhook.incoming',
  'voice',
  'activity.read',
  'activity.write',
  'dm_channels.read',
  'dm_channels.write',
  'relationships.read',
  'profile.read',
  'profile.write',
  'analytics.read',
  // OpenID Connect (id_token on the code exchange, GET /oauth2/userinfo) and
  // linked roles (PUT /users/@me/applications/{id}/role-connection).
  'openid',
  'role_connections.write',
  // Social SDK: lobbies (PUT /lobbies, lobby messages, channel linking) for the
  // app's own lobbies only (src/lib/api/botApi/social.ts).
  'sdk.social_layer',
]);

// Scopes that require another scope to also be present
const SCOPE_DEPENDENCIES: Record<string, string[]> = {
  'email': ['identify'],
  'guilds.join': ['guilds'],
  'guilds.members.read': ['guilds'],
  'rpc.notifications.read': ['rpc'],
  'rpc.voice.read': ['rpc'],
  'rpc.video.write': ['rpc'],
  'rpc.screenshare.write': ['rpc'],
  'applications.commands.update': ['applications.commands'],
  'applications.commands.permissions.update': ['applications.commands'],
  'profile.write': ['profile.read'],
};

// ─── Helpers ───────────────────────────────────────────────

async function getAuth(headers: Record<string, string | undefined>, cookie: Record<string, { value?: unknown }>) {
  const authHeader = headers.authorization ?? null;
  const authToken = cookie.auth_token?.value;
  const cookies: Record<string, string> = {};
  if (typeof authToken === 'string') {
    cookies.auth_token = authToken;
  }
  return authenticateRequest(authHeader, cookies);
}

/**
 * Resolve the authed user and verify they own (or team-share) an application.
 * Returns `{ error }` (already status-stamped) on failure, or `{ app, user }`.
 */
async function requireAppAccess(
  headers: Record<string, string | undefined>,
  cookie: Record<string, { value?: unknown }>,
  appId: string,
  set: { status?: number | string },
): Promise<{ app: any; user: any } | { error: { error: string } }> {
  const { user, error: authError } = await getAuth(headers, cookie);
  if (!user) { set.status = 401; return { error: { error: authError || 'Unauthorized' } }; }
  if (!appId) { set.status = 404; return { error: { error: 'Application not found' } }; }
  const app = await Application.findById(appId);
  if (!app) { set.status = 404; return { error: { error: 'Application not found' } }; }
  let hasAccess = app.ownerId === user.id;
  if (!hasAccess && app.teamId) {
    const team = await DeveloperTeam.findById(app.teamId);
    hasAccess = (team?.members as ITeamMember[] | undefined)?.some((m) => m.userId === user.id) ?? false;
  }
  if (!hasAccess) { set.status = 403; return { error: { error: 'You do not have access to this application' } }; }
  return { app, user };
}

type CheckedImageFile = { data: Buffer; contentType: BotImageType; ext: string };

/**
 * Read a multipart image upload and check it by its bytes (checkImageUpload):
 * PNG / JPEG / GIF / WebP only, at most `maxBytes`. The declared type and the
 * file name are never trusted, so an HTML or SVG file renamed to .png (or sent
 * as image/png) is refused, and the stored object gets the sniffed type and a
 * matching extension.
 */
async function readImageUpload(file: File, maxBytes: number): Promise<({ ok: true } & CheckedImageFile) | { ok: false; message: string }> {
  if (file.size > maxBytes) return { ok: false, message: imageTooLargeMessage(maxBytes) };
  const data = Buffer.from(await file.arrayBuffer());
  const checked = checkImageUpload(data, maxBytes);
  if (!checked.ok) return checked;
  return { ok: true, data, contentType: checked.contentType, ext: checked.ext };
}

/**
 * Upload an application icon / cover under the app's own key prefix
 * (`app-icons/<appId>/`, `app-covers/<appId>/`), then delete the previous
 * file only when its URL provably is one of this app's own uploads on our
 * CDN (src/lib/appDirectory/assets.ts). Legacy keys and any other URL are
 * never deleted, so a stored URL can't be used to delete someone else's media.
 * The image was checked by readImageUpload; storage.upload runs the Trust &
 * Safety scan, attributed to the developer uploading it.
 */
async function uploadAppAsset(app: { id: string; icon?: string | null; coverImage?: string | null }, kind: AppAssetKind, image: CheckedImageFile, uploaderId: string, ip: string) {
  const previous = kind === 'icon' ? app.icon : app.coverImage;
  const result = await storage.upload({
    category: APP_ASSET_CATEGORY[kind],
    contentType: image.contentType,
    data: image.data,
    size: image.data.length,
    filename: `${kind}.${image.ext}`,
    keyScope: app.id.toLowerCase(),
    scanUserId: uploaderId,
    ip,
  });
  if (previous && previous !== result.url && isOwnedAppAssetUrl(previous, config.CDN_URL, kind, app.id)) {
    try { await storage.deleteByUrl(previous); } catch { /* best-effort cleanup */ }
  }
  return result;
}

/** Hosts an Activity URL mapping may never target (the Activities domain itself). */
function activityBlockedHosts(): string[] {
  return [config.ACTIVITIES_DOMAIN, 'activities.localhost'].filter(Boolean);
}

/** Best-effort delete of a cleared Activity image (only this app's own upload, never its cover). */
async function deleteActivityImage(app: { id: string; coverImage?: string | null }, url: string): Promise<void> {
  if (url === app.coverImage || !isOwnedAppAssetUrl(url, config.CDN_URL, 'cover', app.id)) return;
  try { await storage.deleteByUrl(url); } catch { /* best-effort cleanup */ }
}

/** The portal's Activities page payload. */
async function activitiesView(
  app: { id: string; name: string; clientId: string; icon?: string | null; coverImage?: string | null },
  canEdit: boolean,
  warnings: Array<{ index: number | null; field: string | null; message: string }>,
) {
  const { getActivitySettings } = await import('@/lib/services/activitySettings');
  const { getAppApiExtras } = await import('@/lib/services/applicationApiSettings');
  const { listCommands, serializeCommand } = await import('@/lib/services/appCommands');
  const { activityHostLabel } = await import('@/lib/activities/settings');
  const [settings, extras, commands] = await Promise.all([
    getActivitySettings(app.id),
    getAppApiExtras(app.id),
    listCommands(app.id, null),
  ]);
  const entry = commands.find((c) => c.type === 4);
  const label = activityHostLabel(app.clientId);
  return {
    settings,
    maxParticipants: extras.maxParticipants ?? null,
    entryPointCommand: entry ? serializeCommand(entry, app.id) : null,
    activitiesDomain: config.ACTIVITIES_DOMAIN || null,
    activityOrigin: config.ACTIVITIES_DOMAIN && label ? `https://${label}.${config.ACTIVITIES_DOMAIN}` : null,
    warnings,
    canEdit,
  };
}

/** Largest `surfaces` / `sampleData` JSON the widget editor may store. */
const WIDGET_JSON_MAX_BYTES = 64 * 1024;

/** UTF-8 size of a value's JSON form (0 for undefined). */
function jsonBytes(value: unknown): number {
  if (value === undefined) return 0;
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
}

/** Roles a team invite may grant (the portal's Admin / Developer / Viewer). Never 'owner'. */
const INVITABLE_TEAM_ROLES = new Set(['admin', 'developer', 'viewer']);

/** The invite's role, defaulting to developer; null when it is not an invitable role. */
function parseInviteRole(role: unknown): string | null {
  if (role === undefined || role === null || role === '') return 'developer';
  return typeof role === 'string' && INVITABLE_TEAM_ROLES.has(role) ? role : null;
}

/** Owner, or a team owner / admin / developer (same rule as PATCH /applications/:id). */
async function canManageApp(app: { ownerId: string; teamId?: string | null }, userId: string): Promise<boolean> {
  if (app.ownerId === userId) return true;
  if (!app.teamId) return false;
  const team = await DeveloperTeam.findById(app.teamId);
  const member = (team?.members as ITeamMember[] | undefined)?.find((m) => m.userId === userId);
  return Boolean(member && (member.role === 'owner' || member.role === 'admin' || member.role === 'developer'));
}

function activeCooldown(ends: Date | null): Date | null {
  return ends && ends.getTime() > Date.now() ? ends : null;
}

/** The developer portal's Directory page: listing fields, status and verification progress. */
/** Different people who played the app's Activity, or null when it has none (verification by servers). */
async function activityPlayersFor(app: IApplication | null): Promise<number | null> {
  if (!app) return null;
  const { activitiesEnabled } = await import('@/lib/services/activitySettings');
  if (!(await activitiesEnabled(app.id))) return null;
  const { countActivityPlayers } = await import('@/lib/services/activityInstances');
  return countActivityPlayers(app.id);
}

function directoryView(app: IApplication | null, serverCount: number, activityPlayers: number | null = null) {
  if (!app) return null;
  const categories = (app.directoryCategories ?? []).filter(isAppCategory);
  return {
    listing: {
      name: app.name,
      listed: isOwnerListed(app),
      shortDescription: app.description ?? '',
      longDescription: app.directoryLongDescription ?? '',
      categories,
      tags: app.tags ?? [],
      website: app.directoryWebsite ?? null,
      supportUrl: app.directorySupportUrl ?? null,
      termsOfServiceUrl: app.termsOfServiceUrl ?? null,
      privacyPolicyUrl: app.privacyPolicyUrl ?? null,
      coverImage: app.coverImage ?? null,
      icon: app.icon ?? null,
    },
    status: {
      state: directoryState(app),
      problems: listingProblems({ ...app, shortDescription: app.description, categories }),
      delistedReason: app.directoryDelisted ? (app.directoryDelistedReason ?? null) : null,
      featured: !!app.directoryFeatured && !app.directoryDelisted,
      listedAt: app.directoryListedAt ?? null,
      hasBot: !!app.botId,
      botPublic: app.botPublic !== false,
      publicPath: `/bots/${app.id}`,
    },
    verification: {
      status: app.verificationStatus ?? 'none',
      verified: !!app.verified,
      serverCount,
      threshold: VERIFICATION_SERVER_THRESHOLD,
      requirements: verificationRequirements(app, serverCount, activityPlayers),
      note: app.verificationNote ?? null,
      requestedAt: app.verificationRequestedAt ?? null,
      reviewedAt: app.verificationReviewedAt ?? null,
      // Rejected apps wait 7 days before applying again.
      reapplyAfter: activeCooldown(verificationCooldownEndsAt(app)),
    },
  };
}

/** Outbound webhook URLs must be plain http(s): no javascript:, file:, data: and so on. */
function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function generateClientId(): string {
  return String(Date.now() * 2048 + Math.floor(Math.random() * 2048));
}

function generateClientSecret(): string {
  return crypto.randomBytes(32).toString('hex');
}

function generateBotToken(appId: string): string {
  return `${appId}.${crypto.randomBytes(24).toString('hex')}`;
}

/** Which credentials a viewer of an application may see. */
interface AppSecretsAccess { clientSecret: boolean; botToken: boolean }
const NO_SECRETS: AppSecretsAccess = { clientSecret: false, botToken: false };
const ALL_SECRETS: AppSecretsAccess = { clientSecret: true, botToken: true };

/**
 * Credentials `userId` may see on `app`: the owner sees both; team owner /
 * admin / developer roles see the bot token (they manage the bot, like
 * Discord); everyone else (read-only and free-form roles) sees neither. The
 * client secret mints client_credentials tokens, so only the owner sees it.
 */
async function appSecretsFor(app: { ownerId: string; teamId?: string | null }, userId: string): Promise<AppSecretsAccess> {
  if (app.ownerId === userId) return ALL_SECRETS;
  if (!app.teamId) return NO_SECRETS;
  const team = await DeveloperTeam.findById(app.teamId);
  const member = (team?.members as ITeamMember[] | undefined)?.find((m) => m.userId === userId);
  const manages = !!member && (member.role === 'owner' || member.role === 'admin' || member.role === 'developer');
  return { clientSecret: false, botToken: manages };
}

function sanitizeApp(app: any, secrets: AppSecretsAccess = NO_SECRETS) {
  if (!app) return null;
  return {
    id: app.id,
    name: app.name,
    description: app.description,
    icon: app.icon,
    coverImage: app.coverImage,
    botId: app.botId ?? null,
    botPublic: app.botPublic,
    botRequireCodeGrant: app.botRequireCodeGrant,
    botToken: secrets.botToken ? app.botToken : undefined,
    clientId: app.clientId,
    clientSecret: secrets.clientSecret ? app.clientSecret : undefined,
    redirectUris: app.redirectUris,
    scopes: app.scopes,
    installParams: app.installParams,
    customInstallUrl: app.customInstallUrl,
    verified: app.verified,
    verificationStatus: app.verificationStatus,
    serverCount: app.serverCount,
    tags: app.tags,
    teamId: app.teamId ?? null,
    termsOfServiceUrl: app.termsOfServiceUrl,
    privacyPolicyUrl: app.privacyPolicyUrl,
    flags: app.flags,
    // Effective privileged intents (grandfathered apps show them enabled); the
    // internal "configured" marker never leaves the server.
    gatewayIntents: allowedPrivilegedIntents(app),
    interactionsEndpointUrl: app.interactionsEndpointUrl ?? null,
    publicKey: app.publicKey ?? null,
    // Id format the bot API shows this app ('snowflake' or 'uuid', see src/lib/botapi/boundary.ts).
    apiIdFormat: app.apiIdFormat === 'snowflake' ? 'snowflake' : 'uuid',
    createdAt: app.createdAt,
    updatedAt: app.updatedAt,
  };
}

function sanitizeTeam(team: any) {
  if (!team) return null;
  return {
    id: team.id,
    name: team.name,
    icon: team.icon,
    ownerUsername: team.members?.find((m: any) => m.role === 'owner')?.username ?? '',
    memberCount: team.members?.length ?? 0,
    appCount: 0,
    verified: team.verified,
    description: team.description,
    members: team.members?.map((m: any) => ({
      id: m.userId,
      username: m.username,
      avatar: m.avatar,
      role: m.role,
    })) ?? [],
    createdAt: team.createdAt,
  };
}

async function isTeamMember(teamId: string, userId: string): Promise<boolean> {
  const team = await DeveloperTeam.findById(teamId);
  if (!team) return false;
  return (team.members as ITeamMember[] | undefined)?.some((m) => m.userId === userId) ?? false;
}

// ─── Developer Routes ──────────────────────────────────────

export const developerRoutes = new Elysia({ prefix: '/developers' })

// ─── Applications ──────────────────────────────────────────

// List applications
.get('/applications', async ({ headers, cookie, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  const apps = await Application.find({ ownerId: user.id });
  apps.sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  // Batch-fetch bot avatars for apps that have a bot user
  const botIds = apps.map((a: any) => a.botId).filter(Boolean) as string[];
  const botUsers = botIds.length > 0 ? await User.find({ id: { in: botIds }, isBot: true }) : [];
  const botAvatarMap = new Map(botUsers.map((u: any) => [u.id, { avatar: u.avatar, username: u.username }]));

  // The list never carries secrets (client secret, bot token): the app's own
  // pages fetch those when they need them. Server counts are live (the stored
  // server_count column is not kept up to date).
  const { countBotServers } = await import('@/lib/services/appDirectory');
  const serverCounts = await Promise.all(apps.map((a: any) => countBotServers(a.botId).catch(() => a.serverCount ?? 0)));
  const enriched = apps.map((a: any, i: number) => {
    const sanitized = sanitizeApp(a, NO_SECRETS);
    const botInfo = a.botId ? botAvatarMap.get(a.botId) : null;
    return {
      ...sanitized,
      serverCount: serverCounts[i],
      official: a.official === true,
      directoryListed: a.directoryListed ?? null,
      botAvatar: botInfo?.avatar ?? null,
      botUsername: botInfo?.username ?? null,
    };
  });
  const { getApiSuspension } = await import('@/lib/services/apiAccess');
  return { applications: enriched, apiSuspended: (await getApiSuspension(`user:${user.id.toLowerCase()}`)) !== null };
})

// Create application
.post('/applications', async ({ headers, cookie, body, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  // A new application must not be a way around a suspension.
  const { getApiSuspension } = await import('@/lib/services/apiAccess');
  if (await getApiSuspension(`user:${user.id.toLowerCase()}`)) {
    set.status = 403; return { error: 'Your API access is suspended. Contact support@serika.dev to get it back.' };
  }

  const { name } = body as { name?: string };
  if (!name || typeof name !== 'string' || name.trim().length === 0) {
    set.status = 400; return { error: 'Name is required' };
  }
  if (name.length > 32) { set.status = 400; return { error: 'Name must be 32 characters or less' }; }

  const clientId = generateClientId();
  const clientSecret = generateClientSecret();

  const app = await Application.create({
    ownerId: user.id,
    name: name.trim(),
    description: '',
    clientId,
    clientSecret,
    botPublic: true,
    botRequireCodeGrant: false,
    redirectUris: [],
    scopes: ['identify'],
    installParams: { scopes: ['bot', 'applications.commands'], permissions: '0' },
    verified: false,
    verificationStatus: 'none',
    serverCount: 0,
    tags: [],
    flags: 0,
    // New apps get Discord-style numeric ids so discord.js / discord.py work as is.
    apiIdFormat: 'snowflake',
  });

  // Auto-assign active_developer badge
  const { recalculateUserBadges } = await import('@/lib/services/badges');
  void recalculateUserBadges(user.id).catch(() => {});

  return { application: sanitizeApp(app, ALL_SECRETS) }; // just created by this owner
})

// Get application by ID
.get('/applications/:id', async ({ headers, cookie, params, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  if (!params.id) { set.status = 404; return { error: 'Application not found' }; }

  const app = await Application.findById(params.id);
  if (!app) { set.status = 404; return { error: 'Application not found' }; }

  // Check ownership or team membership
  const isOwner = app.ownerId === user.id;
  let hasAccess = isOwner;
  if (!hasAccess && app.teamId) {
    const team = await DeveloperTeam.findById(app.teamId);
    hasAccess = (team?.members as ITeamMember[] | undefined)?.some((m) => m.userId === user.id) ?? false;
  }
  if (!hasAccess) { set.status = 403; return { error: 'You do not have access to this application' }; }

  // Count emojis and webhooks
  const emojis = await AppEmoji.find({ applicationId: app.id });
  const webhooks = await AppWebhook.find({ applicationId: app.id });
  const emojiCount = emojis.length;
  const webhookCount = webhooks.length;

  const sanitized = sanitizeApp(app, await appSecretsFor(app, user.id));
  // applications.server_count is never maintained: count the bot's servers live
  // (the verification card read the stale 0 and never offered "Apply").
  const { countBotServers } = await import('@/lib/services/appDirectory');
  if (sanitized) sanitized.serverCount = await countBotServers(app.botId);
  const { appCaller, getApiSuspension } = await import('@/lib/services/apiAccess');
  const apiSuspended = (await getApiSuspension(appCaller(app).subject)) !== null;
  let botAvatar: string | null = null;
  let botUsername: string | null = null;
  if (app.botId) {
    const botUser = await User.findById(app.botId);
    botAvatar = botUser?.avatar ?? null;
    botUsername = botUser?.username ?? null;
  }
  return { application: { ...sanitized, emojiCount, webhookCount, botAvatar, botUsername, apiSuspended } };
})

// Update application
.patch('/applications/:id', async ({ headers, cookie, params, body, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  if (!params.id) { set.status = 404; return { error: 'Application not found' }; }

  const app = await Application.findById(params.id);
  if (!app) { set.status = 404; return { error: 'Application not found' }; }

  const isOwner = app.ownerId === user.id;
  let hasAccess = isOwner;
  if (!hasAccess && app.teamId) {
    const team = await DeveloperTeam.findById(app.teamId);
    const member = (team?.members as ITeamMember[] | undefined)?.find((m) => m.userId === user.id);
    hasAccess = Boolean(member && (member.role === 'owner' || member.role === 'admin' || member.role === 'developer'));
  }
  if (!hasAccess) { set.status = 403; return { error: 'You do not have permission to edit this application' }; }

  const patch = body as Record<string, unknown>;
  const allowed: string[] = [
    'name', 'description', 'icon', 'coverImage', 'botPublic', 'botRequireCodeGrant',
    'redirectUris', 'scopes', 'installParams', 'customInstallUrl', 'tags',
    'termsOfServiceUrl', 'privacyPolicyUrl', 'rpcOrigins', 'gatewayIntents',
    'apiIdFormat',
    // interactionsEndpointUrl is set only through POST .../bot/interactions-endpoint (verified PING).
  ];

  const updateData: Record<string, unknown> = {};
  for (const key of allowed) {
    if (patch[key] !== undefined) {
      updateData[key] = patch[key];
    }
  }
  if (updateData.gatewayIntents !== undefined) {
    // Only privileged bits are stored, plus the marker that ends grandfathering
    // (src/lib/gateway/intents.ts).
    const stored = toStoredIntents(updateData.gatewayIntents);
    if (stored === null) { set.status = 400; return { error: 'gatewayIntents must be a non-negative integer' }; }
    updateData.gatewayIntents = stored;
  }
  // These values are public in the App Directory (/bots): same limits as the
  // directory PATCH (src/lib/appDirectory/listing.ts).
  const general = validateGeneralAppPatch(updateData);
  if (!general.ok) { set.status = 400; return { error: general.error }; }
  Object.assign(updateData, general.patch);
  if (updateData.apiIdFormat !== undefined) {
    // 'snowflake' = Discord-style numeric ids; 'uuid' (stored as NULL) = legacy ids.
    if (updateData.apiIdFormat !== 'snowflake' && updateData.apiIdFormat !== 'uuid') {
      set.status = 400; return { error: "apiIdFormat must be 'snowflake' or 'uuid'" };
    }
    updateData.apiIdFormat = updateData.apiIdFormat === 'snowflake' ? 'snowflake' : null;
  }

  await Application.updateById(app.id, updateData);
  // Name, description, icon or public flag may show in the App Directory.
  void import('@/lib/services/appDirectory').then((m) => m.invalidateAppDirectory()).catch(() => {});
  if (updateData.apiIdFormat !== undefined) {
    // The bot API reads the format from the cached token lookup: drop it.
    const { invalidateBotTokenCache } = await import('@/lib/services/botTokens');
    invalidateBotTokenCache();
  }
  const updated = await Application.findById(app.id);
  return { application: sanitizeApp(updated, await appSecretsFor(app, user.id)) };
})

// Delete application
.delete('/applications/:id', async ({ headers, cookie, params, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  if (!params.id) { set.status = 404; return { error: 'Application not found' }; }

  const app = await Application.findById(params.id);
  if (!app) { set.status = 404; return { error: 'Application not found' }; }

  if (app.ownerId !== user.id) {
    set.status = 403; return { error: 'Only the owner can delete this application' };
  }

  // Clean up related data
  const emojis = await AppEmoji.find({ applicationId: app.id });
  const webhooks = await AppWebhook.find({ applicationId: app.id });
  await Promise.all([
    ...emojis.map(e => AppEmoji.deleteById(e.id)),
    ...webhooks.map(w => AppWebhook.deleteById(w.id)),
  ]);

  await Application.deleteById(app.id);
  void import('@/lib/services/botTokens').then((m) => m.invalidateBotTokenCache()).catch(() => {});

  // Recalculate active_developer / verified_bot_developer badges
  const { recalculateUserBadges } = await import('@/lib/services/badges');
  void recalculateUserBadges(user.id).catch(() => {});

  return { success: true };
})

// Reset bot token
.post('/applications/:id/bot/reset-token', async ({ headers, cookie, params, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  if (!params.id) { set.status = 404; return { error: 'Application not found' }; }

  const app = await Application.findById(params.id);
  if (!app) { set.status = 404; return { error: 'Application not found' }; }

  const isOwner = app.ownerId === user.id;
  if (!isOwner) { set.status = 403; return { error: 'Only the owner can reset the bot token' }; }

  const newToken = generateBotToken(app.clientId);
  await Application.updateById(app.id, { botToken: newToken });
  // The old token must stop authenticating (and stop skipping the IP rate limit) now.
  void import('@/lib/services/botTokens').then((m) => m.invalidateBotTokenCache()).catch(() => {});

  // Ensure the bot User + keypair exist so the new token actually authenticates.
  const { ensureBotProvisioned } = await import('@/lib/services/appIdentity');
  const updatedApp = await Application.findById(app.id);
  await ensureBotProvisioned(updatedApp);

  return { token: newToken };
})

// Create/enable bot for application
.post('/applications/:id/bot', async ({ headers, cookie, params, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  if (!params.id) { set.status = 404; return { error: 'Application not found' }; }

  const app = await Application.findById(params.id);
  if (!app) { set.status = 404; return { error: 'Application not found' }; }

  if (app.ownerId !== user.id) {
    set.status = 403; return { error: 'Only the owner can enable the bot' };
  }

  // Provision the backing bot User, token, and Ed25519 keypair. Without the bot
  // User, gateway/REST authentication would fail (botId would stay null).
  const { ensureBotProvisioned } = await import('@/lib/services/appIdentity');
  await ensureBotProvisioned(app);

  const updatedApp = await Application.findById(app.id);
  return { application: sanitizeApp(updatedApp, ALL_SECRETS) }; // owner only (checked above)
})

// Set / verify the interactions endpoint URL. Discord-style: we send a signed
// PING and only save the URL if the endpoint acknowledges with { type: 1 }.
.post('/applications/:id/bot/interactions-endpoint', async ({ headers, cookie, params, body, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  if (!params.id) { set.status = 404; return { error: 'Application not found' }; }
  const app = await Application.findById(params.id);
  if (!app) { set.status = 404; return { error: 'Application not found' }; }
  if (app.ownerId !== user.id) {
    set.status = 403; return { error: 'Only the owner can change the interactions endpoint' };
  }

  const url = ((body as Record<string, unknown>)?.url as string | undefined)?.trim() || null;

  if (!url) {
    await Application.updateById(app.id, { interactionsEndpointUrl: null });
    return { interactionsEndpointUrl: null };
  }

  // Each save sends a signed PING: limit per user.
  const { checkRateLimit } = await import('@/lib/security');
  if (!(await checkRateLimit('interactionsEndpointVerify', user.id)).success) { set.status = 429; return { error: 'Too many attempts. Try again later.' }; }
  const { isAcceptableEndpointUrl, verifyInteractionsEndpointSafely } = await import('@/lib/botapi/endpointVerify');
  if (!isAcceptableEndpointUrl(url)) { set.status = 400; return { error: 'The interactions endpoint must be an https URL' }; }

  // Make sure the app has a keypair to sign with.
  const { ensureBotProvisioned } = await import('@/lib/services/appIdentity');
  const provisioned = await ensureBotProvisioned(app);

  // Public addresses only (checked on the request itself), no redirects, capped reply.
  const ok = await verifyInteractionsEndpointSafely({
    url,
    privateKeyPem: provisioned.privateKeyPem,
    clientId: provisioned.clientId,
  });
  if (!ok) {
    set.status = 400;
    return { error: 'The interactions endpoint did not respond to our PING with a valid PONG.' };
  }

  await Application.updateById(app.id, { interactionsEndpointUrl: url });
  return { interactionsEndpointUrl: url };
}, {
  body: t.Object({ url: t.Optional(t.Union([t.String(), t.Null()])) }),
})

// Linked Discord bot (same service as PUT /api/v10/applications/@me/discord-link).
// Team members can see it; owners and team owners / admins / developers can
// change it. The pasted Discord token is checked with Discord and dropped.
.get('/applications/:id/discord-link', async ({ headers, cookie, params, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  const { getDiscordLink, discordBotUsername } = await import('@/lib/services/applicationDiscordLink');
  const link = await getDiscordLink(access.app.id);
  if (!link) return { link: null };
  const username = await discordBotUsername(link.discord_bot_user_id).catch(() => null);
  return { link: { ...link, discord_username: username } };
})
.put('/applications/:id/discord-link', async ({ headers, cookie, params, body, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  if (!(await canManageApp(access.app, access.user.id))) { set.status = 403; return { error: 'You cannot change this application' }; }
  const { parseDiscordLinkBody } = await import('@/lib/discord/botLink');
  const parsed = parseDiscordLinkBody(body);
  if (!parsed.ok) { set.status = 400; return { error: 'That is not a Discord bot token' }; }
  const { linkDiscordBotWithToken, rememberDiscordBotUsername } = await import('@/lib/services/applicationDiscordLink');
  const result = await linkDiscordBotWithToken(access.app.id, parsed.token);
  if (!result.ok) {
    set.status = result.status;
    if (result.status === 429) return { error: 'Too many attempts. Try again later.' };
    if (result.status === 400) return { error: 'Discord did not accept that bot token' };
    return { error: 'Could not reach Discord. Try again later.' };
  }
  rememberDiscordBotUsername(result.link.discord_bot_user_id, result.discordUsername);
  return { link: { ...result.link, discord_username: result.discordUsername } };
})
.delete('/applications/:id/discord-link', async ({ headers, cookie, params, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  if (!(await canManageApp(access.app, access.user.id))) { set.status = 403; return { error: 'You cannot change this application' }; }
  const { removeDiscordLink } = await import('@/lib/services/applicationDiscordLink');
  await removeDiscordLink(access.app.id);
  return { link: null };
})

// Reset client secret
.post('/applications/:id/oauth2/reset-secret', async ({ headers, cookie, params, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  if (!params.id) { set.status = 404; return { error: 'Application not found' }; }

  const app = await Application.findById(params.id);
  if (!app) { set.status = 404; return { error: 'Application not found' }; }

  if (app.ownerId !== user.id) {
    set.status = 403; return { error: 'Only the owner can reset the client secret' };
  }

  const newSecret = generateClientSecret();
  await Application.updateById(app.id, { clientSecret: newSecret });

  return { clientSecret: newSecret };
})

// Apply for bot verification (bot must be in 100+ servers). Moves the app to
// 'pending' so staff can review it; repeat applications are no-ops.
.post('/applications/:id/verification', async ({ headers, cookie, params, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  const { app, user } = access;
  if (app.ownerId !== user.id) {
    set.status = 403; return { error: 'Only the owner can apply for verification' };
  }
  if (app.verified || app.verificationStatus === 'approved') {
    set.status = 400; return { error: 'Application is already verified' };
  }
  if (app.verificationStatus === 'pending') {
    return { verificationStatus: 'pending' };
  }
  if (!(await checkRateLimit('appDirectoryEdit', user.id)).success) { set.status = 429; return { error: 'Too many requests. Try again later.' }; }
  const cooldownEnds = verificationCooldownEndsAt(app);
  if (cooldownEnds && cooldownEnds.getTime() > Date.now()) {
    set.status = 400;
    return { error: `Your last request was not approved. You can apply again after ${cooldownEnds.toISOString().slice(0, 10)}.`, retryAfter: cooldownEnds.toISOString() };
  }
  if (!app.botId) {
    set.status = 400; return { error: 'Enable the bot before applying for verification' };
  }
  const { countBotServers } = await import('@/lib/services/appDirectory');
  const serverCount = await countBotServers(app.botId);
  // Apps with an Activity qualify by different players instead of servers (CORD-92).
  const { activitiesEnabled } = await import('@/lib/services/activitySettings');
  if (await activitiesEnabled(app.id)) {
    const { countActivityPlayers } = await import('@/lib/services/activityInstances');
    const players = await countActivityPlayers(app.id);
    if (players < VERIFICATION_PLAYER_THRESHOLD) {
      set.status = 400; return { error: `At least ${VERIFICATION_PLAYER_THRESHOLD} different people must play your Activity before you can apply` };
    }
  } else if (serverCount < VERIFICATION_SERVER_THRESHOLD) {
    set.status = 400; return { error: `Your bot must be in at least ${VERIFICATION_SERVER_THRESHOLD} servers to apply` };
  }
  // Staff review it in Settings → Admin → Apps & Bots (/api/admin/apps).
  await Application.updateById(app.id, { verificationStatus: 'pending', verificationRequestedAt: new Date(), verificationNote: null });
  return { verificationStatus: 'pending' };
})

// ─── Application Emojis ────────────────────────────────────

// ─── Toka access (src/lib/toka/access.ts) ──────────────────
.get('/applications/:id/toka', async ({ headers, cookie, params, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  const { getTokaAccess } = await import('@/lib/services/tokaAccess');
  const { askAgainAt } = await import('@/lib/toka/access');
  const toka = await getTokaAccess(access.app);
  return {
    access: toka && {
      status: toka.status, purpose: toka.purpose, requestedAt: toka.requestedAt?.toISOString() ?? null, automatic: toka.automatic,
      reviewedAt: toka.reviewedAt?.toISOString() ?? null, note: toka.note, askAgainAt: askAgainAt(toka)?.toISOString() ?? null,
    },
    isOwner: access.app.ownerId === access.user.id,
    hasBot: Boolean(access.app.botId),
  };
})
.post('/applications/:id/toka', async ({ headers, cookie, params, body, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  const { app, user } = access;
  const { getTokaAccess, requestTokaAccess } = await import('@/lib/services/tokaAccess');
  const { planTokaRequest } = await import('@/lib/toka/access');
  const plan = planTokaRequest({
    isOwner: app.ownerId === user.id, hasBot: Boolean(app.botId), current: await getTokaAccess(app),
    purpose: (body as { purpose?: unknown } | null)?.purpose,
  });
  if (!plan.ok) { set.status = plan.status; return { error: plan.error }; }
  if (!(await checkRateLimit('tokaAccessRequest', user.id)).success) { set.status = 429; return { error: 'Too many requests. Try again later.' }; }
  // Staff review it in Settings → Admin → Apps & Bots → Toka (/api/admin/apps/toka).
  if (!(await requestTokaAccess(app.id, user.id, plan.value.purpose))) { set.status = 409; return { error: 'Your request is already waiting for review' }; }
  return { status: 'pending' };
})
.get('/applications/:id/emojis', async ({ headers, cookie, params, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;

  const emojis = await AppEmoji.find({ applicationId: params.id });
  emojis.sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return { emojis: emojis.map((e: any) => ({
    id: e.id,
    name: e.name,
    image: e.image,
    animated: e.animated,
    createdAt: e.createdAt,
  })) };
})

.post('/applications/:id/emojis', async ({ headers, cookie, params, body, request, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  if (!(await canManageApp(access.app, access.user.id))) { set.status = 403; return { error: 'You do not have permission to edit this application' }; }
  const { app, user } = access;

  const ip = getClientIP(request);
  const rateLimit = await checkRateLimit('upload', `${user.id}:${ip}`);
  if (!rateLimit.success) { set.status = 429; return { error: 'Upload rate limited', retryAfter: rateLimit.retryAfter }; }

  const { name, image } = (body ?? {}) as { name?: unknown; image?: unknown };
  if (!name || !image) { set.status = 400; return { error: 'Name and image are required' }; }

  // Same rules as the bot API's application emojis and guild emoji uploads:
  // the type is sniffed from the bytes, size-capped, scanned by Trust & Safety
  // and stored on the CDN (not as base64 in the row). `animated` comes from
  // the image itself.
  const { createAppEmojiRecord } = await import('@/lib/botapi/expressions');
  const created = await createAppEmojiRecord(app.id, { name: typeof name === 'string' ? name.trim() : name, image }, { userId: user.id, ip });
  if (!created.ok) { set.status = created.status; return { error: created.message }; }
  const emoji = created.emoji;

  return { emoji: {
    id: emoji.id,
    name: emoji.name,
    image: emoji.image,
    animated: emoji.animated,
  }};
})

.delete('/applications/:id/emojis/:emojiId', async ({ headers, cookie, params, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  if (!(await canManageApp(access.app, access.user.id))) { set.status = 403; return { error: 'You do not have permission to edit this application' }; }

  const emoji = await AppEmoji.findById(params.emojiId);
  if (emoji && emoji.applicationId === params.id) {
    await AppEmoji.deleteById(emoji.id);
  }
  return { success: true };
})

// ─── Application Webhooks ──────────────────────────────────

.get('/applications/:id/webhooks', async ({ headers, cookie, params, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;

  const webhooks = await AppWebhook.find({ applicationId: params.id });
  webhooks.sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return { webhooks: webhooks.map((w: any) => ({
    id: w.id,
    name: w.name,
    url: w.url,
    events: w.events,
    active: w.active,
    createdAt: w.createdAt,
  })) };
})

.post('/applications/:id/webhooks', async ({ headers, cookie, params, body, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  if (!(await canManageApp(access.app, access.user.id))) { set.status = 403; return { error: 'You do not have permission to edit this application' }; }

  const { name, url, events } = body as { name?: string; url?: string; events?: string[] };
  if (!name || !url) { set.status = 400; return { error: 'Name and URL are required' }; }

  if (!isHttpUrl(url)) { set.status = 400; return { error: 'Invalid URL' }; }

  const webhook = await AppWebhook.create({
    applicationId: params.id,
    name: name.trim(),
    url,
    events: events ?? [],
    active: true,
  });

  return { webhook: {
    id: webhook.id,
    name: webhook.name,
    url: webhook.url,
    events: webhook.events,
    active: webhook.active,
  }};
})

.patch('/applications/:id/webhooks/:webhookId', async ({ headers, cookie, params, body, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  if (!(await canManageApp(access.app, access.user.id))) { set.status = 403; return { error: 'You do not have permission to edit this application' }; }

  const webhook = await AppWebhook.findById(params.webhookId);
  if (!webhook || webhook.applicationId !== params.id) {
    set.status = 404; return { error: 'Webhook not found' };
  }

  const patch = body as Record<string, unknown>;
  const updateData: Record<string, any> = {};
  if (patch.active !== undefined) updateData.active = patch.active;
  if (patch.events !== undefined) updateData.events = patch.events;
  if (patch.name !== undefined) updateData.name = patch.name;
  if (patch.url !== undefined) {
    if (typeof patch.url !== 'string' || !isHttpUrl(patch.url)) { set.status = 400; return { error: 'Invalid URL' }; }
    updateData.url = patch.url;
  }

  await AppWebhook.updateById(webhook.id, updateData);
  const updated = await AppWebhook.findById(webhook.id);
  return {
    id: updated!.id,
    name: updated!.name,
    url: updated!.url,
    events: updated!.events,
    active: updated!.active,
  };
})

.delete('/applications/:id/webhooks/:webhookId', async ({ headers, cookie, params, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  if (!(await canManageApp(access.app, access.user.id))) { set.status = 403; return { error: 'You do not have permission to edit this application' }; }

  const webhook = await AppWebhook.findById(params.webhookId);
  if (webhook && webhook.applicationId === params.id) {
    await AppWebhook.deleteById(webhook.id);
  }
  return { success: true };
})

// ─── Application Team ──────────────────────────────────────

.get('/applications/:id/team', async ({ headers, cookie, params, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  const { app } = access;

  if (!app.teamId) {
    // Solo owner — return just the owner
    const owner = await User.findById(app.ownerId);
    return { members: [{
      id: owner!.id,
      username: owner!.username,
      avatar: owner!.avatar,
      role: 'owner' as const,
    }]};
  }

  const team = await DeveloperTeam.findById(app.teamId);
  return { members: (team?.members as ITeamMember[] | undefined)?.map((m) => ({
    id: m.userId,
    username: m.username,
    avatar: m.avatar,
    role: m.role,
  })) ?? [] };
})

.post('/applications/:id/team/invite', async ({ headers, cookie, params, body, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  if (!params.id) { set.status = 404; return { error: 'Not found' }; }

  const app = await Application.findById(params.id);
  if (!app) { set.status = 404; return { error: 'Application not found' }; }

  if (app.ownerId !== user.id) {
    set.status = 403; return { error: 'Only the owner can invite members' };
  }

  const { username, role: requestedRole } = body as { username?: string; role?: unknown };
  const role = parseInviteRole(requestedRole);
  if (!role) { set.status = 400; return { error: 'Role must be admin, developer or viewer' }; }
  const invitee = await User.findOne({ username: username?.trim() });
  if (!invitee) { set.status = 404; return { error: 'User not found' }; }

  // For solo apps, create a team first
  if (!app.teamId) {
    const team = await DeveloperTeam.create({
      name: `${app.name} Team`,
      ownerId: app.ownerId,
      members: [
        { userId: app.ownerId, username: user.username, avatar: user.avatar, role: 'owner' },
        { userId: invitee.id, username: invitee.username, avatar: invitee.avatar, role },
      ],
    });
    await Application.updateById(app.id, { teamId: team.id });
    return { member: {
      id: invitee.id,
      username: invitee.username,
      avatar: invitee.avatar,
      role,
    }};
  }

  const team = await DeveloperTeam.findById(app.teamId);
  if ((team?.members as ITeamMember[] | undefined)?.some((m) => m.userId === invitee.id)) {
    set.status = 400; return { error: 'User is already a member' };
  }

  (team!.members as ITeamMember[]).push({
    userId: invitee.id,
    username: invitee.username,
    avatar: invitee.avatar,
    role,
  });
  await DeveloperTeam.updateById(team!.id, { members: team!.members });

  return { member: {
    id: invitee.id,
    username: invitee.username,
    avatar: invitee.avatar,
    role,
  }};
})

.delete('/applications/:id/team/:memberId', async ({ headers, cookie, params, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  if (!params.id) { set.status = 404; return { error: 'Not found' }; }

  const app = await Application.findById(params.id);
  if (!app) { set.status = 404; return { error: 'Application not found' }; }

  if (!app.teamId) { set.status = 400; return { error: 'No team for this application' }; }

  const team = await DeveloperTeam.findById(app.teamId);
  if (!team) { set.status = 404; return { error: 'Team not found' }; }

  // Only owner or admin can remove
  const requester = (team.members as ITeamMember[]).find((m) => m.userId === user.id);
  if (!requester || (requester.role !== 'owner' && requester.role !== 'admin')) {
    set.status = 403; return { error: 'You do not have permission to remove members' };
  }

  // The team's real owner (and the app's owner) stay; the member's role string is not trusted.
  if (params.memberId === team.ownerId || params.memberId === app.ownerId) {
    set.status = 400; return { error: 'Cannot remove the team owner' };
  }

  team.members = (team.members as ITeamMember[]).filter((m) => m.userId !== params.memberId);
  await DeveloperTeam.updateById(team.id, { members: team.members });
  return { success: true };
})

// ─── Teams ─────────────────────────────────────────────────

.get('/teams', async ({ headers, cookie, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  const allTeams = await DeveloperTeam.find({});
  const teams = allTeams
    .filter((t: any) => t.members?.some((m: any) => m.userId === user.id))
    .sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  // Get app counts per team — batch fetch all apps for all teams in one query
  const teamIds = teams.map((t: any) => t.id);
  const allApps = teamIds.length > 0 ? await Application.find({ teamId: { in: teamIds } }) : [];
  const appCountByTeam = new Map<string, number>();
  for (const app of allApps as IApplication[]) {
    const teamId = app.teamId || '';
    appCountByTeam.set(teamId, (appCountByTeam.get(teamId) || 0) + 1);
  }
  const teamsWithCounts = teams.map((team: any) => ({
    ...sanitizeTeam(team),
    appCount: appCountByTeam.get(team.id) || 0,
  }));

  return { teams: teamsWithCounts };
})

.post('/teams', async ({ headers, cookie, body, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  const { name } = body as { name?: string };
  if (!name || name.trim().length === 0) { set.status = 400; return { error: 'Team name is required' }; }

  const team = await DeveloperTeam.create({
    name: name.trim(),
    ownerId: user.id,
    members: [{
      userId: user.id,
      username: user.username,
      avatar: user.avatar,
      role: 'owner',
    }],
  });

  return { team: sanitizeTeam(team) };
})

.get('/teams/:id', async ({ headers, cookie, params, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  if (!params.id) { set.status = 404; return { error: 'Team not found' }; }

  const team = await DeveloperTeam.findById(params.id);
  if (!team) { set.status = 404; return { error: 'Team not found' }; }

  const isMember = (team.members as ITeamMember[]).some((m) => m.userId === user.id);
  if (!isMember) { set.status = 403; return { error: 'You are not a member of this team' }; }

  return { team: sanitizeTeam(team) };
})

.patch('/teams/:id', async ({ headers, cookie, params, body, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  if (!params.id) { set.status = 404; return { error: 'Team not found' }; }

  const team = await DeveloperTeam.findById(params.id);
  if (!team) { set.status = 404; return { error: 'Team not found' }; }

  const member = (team.members as ITeamMember[]).find((m) => m.userId === user.id);
  if (!member || (member.role !== 'owner' && member.role !== 'admin')) {
    set.status = 403; return { error: 'You do not have permission to edit this team' };
  }

  const { name, description, icon } = body as { name?: string; description?: string; icon?: unknown };
  const updateData: Record<string, any> = {};
  if (name !== undefined) updateData.name = name.trim();
  if (description !== undefined) updateData.description = description;
  if (icon !== undefined) {
    // Only a file already on our CDN (or null to clear): never a data URI
    // stored in the row unscanned, nor a link to another host.
    const parsedIcon = parseTeamIconPatch(icon, config.CDN_URL);
    if (!parsedIcon.ok) { set.status = 400; return { error: parsedIcon.error }; }
    updateData.icon = parsedIcon.value;
  }

  await DeveloperTeam.updateById(team.id, updateData);
  const updated = await DeveloperTeam.findById(team.id);
  return { team: sanitizeTeam(updated) };
})

.delete('/teams/:id', async ({ headers, cookie, params, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  if (!params.id) { set.status = 404; return { error: 'Team not found' }; }

  const team = await DeveloperTeam.findById(params.id);
  if (!team) { set.status = 404; return { error: 'Team not found' }; }

  if (team.ownerId !== user.id) {
    set.status = 403; return { error: 'Only the team owner can delete it' };
  }

  // Unlink applications from this team
  const apps = await Application.find({ teamId: team.id });
  await Promise.all(apps.map(a => Application.updateById(a.id, { teamId: null })));
  await DeveloperTeam.deleteById(team.id);
  return { success: true };
})

// Invite member to team
.post('/teams/:id/members', async ({ headers, cookie, params, body, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  if (!params.id) { set.status = 404; return { error: 'Team not found' }; }

  const team = await DeveloperTeam.findById(params.id);
  if (!team) { set.status = 404; return { error: 'Team not found' }; }

  const requester = (team.members as ITeamMember[]).find((m) => m.userId === user.id);
  if (!requester || (requester.role !== 'owner' && requester.role !== 'admin')) {
    set.status = 403; return { error: 'You do not have permission to invite members' };
  }

  const { username, role: requestedRole } = body as { username?: string; role?: unknown };
  const role = parseInviteRole(requestedRole);
  if (!role) { set.status = 400; return { error: 'Role must be admin, developer or viewer' }; }
  const invitee = await User.findOne({ username: username?.trim() });
  if (!invitee) { set.status = 404; return { error: 'User not found' }; }

  if ((team.members as ITeamMember[]).some((m) => m.userId === invitee.id)) {
    set.status = 400; return { error: 'User is already a member' };
  }

  (team.members as ITeamMember[]).push({
    userId: invitee.id,
    username: invitee.username,
    avatar: invitee.avatar,
    role,
  });
  await DeveloperTeam.updateById(team.id, { members: team.members });

  return { member: {
    id: invitee.id,
    username: invitee.username,
    avatar: invitee.avatar,
    role,
  }};
})

// Remove member from team
.delete('/teams/:id/members/:memberId', async ({ headers, cookie, params, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  if (!params.id) { set.status = 404; return { error: 'Team not found' }; }

  const team = await DeveloperTeam.findById(params.id);
  if (!team) { set.status = 404; return { error: 'Team not found' }; }

  const requester = (team.members as ITeamMember[]).find((m) => m.userId === user.id);
  if (!requester || (requester.role !== 'owner' && requester.role !== 'admin')) {
    set.status = 403; return { error: 'You do not have permission to remove members' };
  }

  // Based on the team's real owner, not on a member's role string.
  if (params.memberId === team.ownerId) { set.status = 400; return { error: 'Cannot remove the team owner' }; }

  team.members = (team.members as ITeamMember[]).filter((m) => m.userId !== params.memberId);
  await DeveloperTeam.updateById(team.id, { members: team.members });
  return { success: true };
})



// ─── Gateway URL ───────────────────────────────────────────

.get('/gateway', () => ({
  url: config.GATEWAY_URL,
}))

.get('/gateway/bot', async ({ headers, set }) => {
  const { callerOfRequest, guardApiRequest } = await import('@/lib/services/apiAccess');
  const caller = headers.authorization?.startsWith('Bot ') ? await callerOfRequest(headers.authorization) : null;
  if (!caller) { set.status = 401; return { error: 'Unauthorized' }; }
  const { botRequestBuckets } = await import('@/lib/security/botRateLimit');
  const guarded = await guardApiRequest(caller.who, botRequestBuckets(caller.key, 'GET', '/v10/gateway/bot'));
  if ('answer' in guarded) { Object.assign(set.headers, guarded.answer.headers); set.status = guarded.answer.status; return guarded.answer.body; }
  Object.assign(set.headers, guarded.headers);
  const { gatewayBotInfo } = await import('@/lib/botapi/guildExtras');
  return { ...(await gatewayBotInfo(caller.key)), url: config.GATEWAY_URL };
})

// ─── Application Analytics ─────────────────────────────────

.get('/applications/:id/analytics', async ({ headers, cookie, params, query, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  if (!params.id) { set.status = 404; return { error: 'Application not found' }; }
  const app = await Application.findById(params.id);
  if (!app) { set.status = 404; return { error: 'Application not found' }; }
  if (app.ownerId !== user.id && !(app.teamId && await isTeamMember(app.teamId, user.id))) {
    set.status = 403; return { error: 'Forbidden' };
  }

  const days = parseInt(query.days as string) || 30;
  const since = new Date(Date.now() - days * 86400000);

  // Get server count where bot is a member
  const { ServerMember } = await import('@/lib/models');
  const botUser = app.botId ? await User.findById(app.botId) : null;
  const botMemberships = botUser ? await ServerMember.find({ userId: botUser.id }) : [];
  const serverCount = botMemberships.length;

  return {
    server_count: serverCount,
    active_users: 0,
    commands_used_today: 0,
    commands_used_30d: 0,
    interactions_today: 0,
    interactions_30d: 0,
    since: since.toISOString(),
  };
})

// ─── Application Directory ─────────────────────────────────
// The owner's App Directory listing (/bots, App Discovery) and verification
// progress. Rules: src/lib/appDirectory/listing.ts. Staff moderation lives in
// src/lib/api/appDirectory.ts (/api/admin/apps, apps.manage).

.get('/applications/:id/directory', async ({ headers, cookie, params, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  const { app, user } = access;
  const { countBotServers } = await import('@/lib/services/appDirectory');
  const serverCount = await countBotServers(app.botId);
  return { ...directoryView(app, serverCount, await activityPlayersFor(app)), canEdit: await canManageApp(app, user.id) };
})

.patch('/applications/:id/directory', async ({ headers, cookie, params, body, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  const { app, user } = access;
  if (!(await canManageApp(app, user.id))) { set.status = 403; return { error: 'You do not have permission to edit this application' }; }
  if (!(await checkRateLimit('appDirectoryEdit', user.id)).success) { set.status = 429; return { error: 'Too many changes. Try again later.' }; }

  // Older clients sent { summary } for the short description.
  const raw = (body && typeof body === 'object' ? { ...(body as Record<string, unknown>) } : body) as Record<string, unknown>;
  if (raw && raw.summary !== undefined && raw.shortDescription === undefined) raw.shortDescription = raw.summary;
  const parsed = validateListingPatch(raw);
  if (!parsed.ok) { set.status = 400; return { error: parsed.error }; }
  const patch = parsed.patch;

  const wasListed = isOwnerListed(app);
  const merged = {
    botId: app.botId,
    botPublic: app.botPublic,
    shortDescription: patch.shortDescription ?? app.description,
    categories: patch.categories ?? app.directoryCategories ?? [],
  };
  const willBeListed = patch.listed ?? wasListed;
  if (willBeListed) {
    const problems = listingProblems(merged).filter((p) => patch.listed === true || p === 'missing_description' || p === 'missing_category');
    if (problems.length > 0) {
      set.status = 400;
      return { error: 'Complete the listing before publishing it', problems };
    }
  }

  const update: Record<string, unknown> = {};
  if (patch.listed !== undefined) {
    update.directoryListed = patch.listed;
    if (patch.listed && !wasListed) update.directoryListedAt = new Date();
  }
  if (patch.shortDescription !== undefined) update.description = patch.shortDescription;
  if (patch.longDescription !== undefined) update.directoryLongDescription = patch.longDescription;
  if (patch.categories !== undefined) update.directoryCategories = patch.categories;
  if (patch.tags !== undefined) update.tags = patch.tags;
  if (patch.website !== undefined) update.directoryWebsite = patch.website;
  if (patch.supportUrl !== undefined) update.directorySupportUrl = patch.supportUrl;
  if (patch.termsOfServiceUrl !== undefined) update.termsOfServiceUrl = patch.termsOfServiceUrl;
  if (patch.privacyPolicyUrl !== undefined) update.privacyPolicyUrl = patch.privacyPolicyUrl;
  if (patch.coverImage === null) update.coverImage = null;
  if (Object.keys(update).length > 0) {
    update.updatedAt = new Date();
    await Application.updateById(app.id, update);
  }

  const { countBotServers, invalidateAppDirectory } = await import('@/lib/services/appDirectory');
  invalidateAppDirectory();
  const updated = await Application.findById(app.id);
  return { ...directoryView(updated, await countBotServers(updated?.botId), await activityPlayersFor(updated)), canEdit: true };
})

// Upload the App Directory cover image (shown on /bots/:id).
.post('/applications/:id/cover', async ({ headers, cookie, params, body, request, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  const { app, user } = access;
  if (!(await canManageApp(app, user.id))) { set.status = 403; return { error: 'You do not have permission to edit this application' }; }

  const ip = getClientIP(request);
  const rateLimit = await checkRateLimit('upload', `${user.id}:${ip}`);
  if (!rateLimit.success) { set.status = 429; return { error: 'Upload rate limited', retryAfter: rateLimit.retryAfter }; }

  const { file } = body as { file?: File };
  if (!file) { set.status = 400; return { error: 'No file provided' }; }
  const image = await readImageUpload(file, config.MAX_BANNER_SIZE);
  if (!image.ok) { set.status = 400; return { error: image.message }; }

  try {
    const result = await uploadAppAsset(app, 'cover', image, user.id, ip);
    await Application.updateById(app.id, { coverImage: result.url, updatedAt: new Date() });
    const { invalidateAppDirectory } = await import('@/lib/services/appDirectory');
    invalidateAppDirectory();
    return { success: true, url: result.url };
  } catch (error: unknown) {
    if (error instanceof ContentBlockedError) { set.status = 403; return { error: error.message }; }
    console.error('App cover upload error:', error);
    set.status = 500;
    return { error: 'Failed to upload cover image' };
  }
}, {
  body: t.Object({ file: t.File() }),
})

// ─── Activities (Embedded App SDK, CORD-92) ────────────────
// The portal's Activities page: on/off, URL mappings for the Activities proxy,
// platforms, orientation, age gate, shelf name/art, max participants. Rules:
// src/lib/activities/settings.ts; storage + entry point command:
// src/lib/services/activitySettings.ts. Design: docs/architecture/activities.md.

.get('/applications/:id/activities', async ({ headers, cookie, params, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  const { app, user } = access;
  return activitiesView(app, await canManageApp(app, user.id), []);
})

.patch('/applications/:id/activities', async ({ headers, cookie, params, body, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  const { app, user } = access;
  if (!(await canManageApp(app, user.id))) { set.status = 403; return { error: 'You do not have permission to edit this application' }; }
  if (!(await checkRateLimit('activitySettingsEdit', user.id)).success) { set.status = 429; return { error: 'Too many changes. Try again later.' }; }
  const { getActivitySettings, updateActivitySettings } = await import('@/lib/services/activitySettings');
  const { validateActivitySettingsPatch } = await import('@/lib/activities/settings');
  const current = await getActivitySettings(app.id);
  // The image is set only by uploading it (POST .../activities/image); a PATCH may only clear it.
  const parsed = validateActivitySettingsPatch(body, current, {
    blockedHosts: activityBlockedHosts(),
    isOwnedImageUrl: (url) => url === current.imageUrl,
  });
  if (!parsed.ok) { set.status = 400; return { error: parsed.error, mappingErrors: parsed.mappingErrors ?? [] }; }
  if (parsed.patch.imageUrl === null && current.imageUrl) await deleteActivityImage(app, current.imageUrl);
  await updateActivitySettings(app, parsed.patch);
  const fresh = await Application.findById(app.id);
  return activitiesView(fresh ?? app, true, parsed.warnings);
})

// Upload the Activity's shelf / invitation card art. Stored under the app's
// cover prefix; only the previous Activity image is ever deleted.
.post('/applications/:id/activities/image', async ({ headers, cookie, params, body, request, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;
  const { app, user } = access;
  if (!(await canManageApp(app, user.id))) { set.status = 403; return { error: 'You do not have permission to edit this application' }; }
  const ip = getClientIP(request);
  const rateLimit = await checkRateLimit('upload', `${user.id}:${ip}`);
  if (!rateLimit.success) { set.status = 429; return { error: 'Upload rate limited', retryAfter: rateLimit.retryAfter }; }
  const { file } = body as { file?: File };
  if (!file) { set.status = 400; return { error: 'No file provided' }; }
  const image = await readImageUpload(file, config.MAX_BANNER_SIZE);
  if (!image.ok) { set.status = 400; return { error: image.message }; }
  const { getActivitySettings, updateActivitySettings } = await import('@/lib/services/activitySettings');
  try {
    const current = await getActivitySettings(app.id);
    // Never the app's cover: uploadAppAsset deletes the `coverImage` it is given.
    const previous = current.imageUrl && current.imageUrl !== app.coverImage ? current.imageUrl : null;
    const result = await uploadAppAsset({ id: app.id, coverImage: previous }, 'cover', image, user.id, ip);
    await updateActivitySettings(app, { imageUrl: result.url });
    return { success: true, url: result.url };
  } catch (error: unknown) {
    if (error instanceof ContentBlockedError) { set.status = 403; return { error: error.message }; }
    console.error('Activity image upload error:', error);
    set.status = 500;
    return { error: 'Failed to upload image' };
  }
}, {
  body: t.Object({ file: t.File() }),
})

// ─── Get Individual App Emoji ──────────────────────────────

.get('/applications/:id/emojis/:emojiId', async ({ headers, cookie, params, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;

  if (!params.emojiId) { set.status = 404; return { error: 'Emoji not found' }; }
  const emoji = await AppEmoji.findById(params.emojiId);
  if (!emoji || emoji.applicationId !== params.id) {
    set.status = 404; return { error: 'Emoji not found' };
  }
  return {
    id: emoji.id,
    name: emoji.name,
    image: emoji.image,
    animated: emoji.animated ?? false,
  };
})

// ─── Get Individual App Webhook ────────────────────────────

.get('/applications/:id/webhooks/:webhookId', async ({ headers, cookie, params, set }) => {
  const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
  if ('error' in access) return access.error;

  if (!params.webhookId) { set.status = 404; return { error: 'Webhook not found' }; }
  const webhook = await AppWebhook.findById(params.webhookId);
  if (!webhook || webhook.applicationId !== params.id) {
    set.status = 404; return { error: 'Webhook not found' };
  }
  return {
    id: webhook.id,
    name: webhook.name,
    url: webhook.url,
    events: webhook.events,
    active: webhook.active,
  };
})

// ─── Application Bot Info ──────────────────────────────────

.get('/applications/:id/bot', async ({ headers, cookie, params, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  if (!params.id) { set.status = 404; return { error: 'Application not found' }; }
  const app = await Application.findById(params.id);
  if (!app) { set.status = 404; return { error: 'Application not found' }; }
  if (app.ownerId !== user.id && !(app.teamId && await isTeamMember(app.teamId, user.id))) {
    set.status = 403; return { error: 'Forbidden' };
  }

  if (!app.botId) { return { bot: null }; }

  const botUser = await User.findById(app.botId);
  if (!botUser) { return { bot: null }; }

  // Same rule as GET /applications/:id: read-only team members never see the token.
  const secrets = await appSecretsFor(app, user.id);

  return {
    bot: {
      id: botUser.id,
      username: botUser.username,
      displayName: botUser.displayName ?? botUser.username,
      avatar: botUser.avatar,
      banner: botUser.banner ?? null,
      public: app.botPublic ?? false,
      require_code_grant: app.botRequireCodeGrant ?? false,
      token: secrets.botToken ? (app.botToken ?? null) : null,
    },
  };
})

// Update the bot user's profile (username / display name).
.patch('/applications/:id/bot', async ({ headers, cookie, params, body, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  const app = await Application.findById(params.id);
  if (!app) { set.status = 404; return { error: 'Application not found' }; }
  if (app.ownerId !== user.id) { set.status = 403; return { error: 'Only the owner can edit the bot profile' }; }
  if (!app.botId) { set.status = 400; return { error: 'Enable the bot before editing its profile' }; }

  const { username, displayName } = (body as { username?: string; displayName?: string });
  const updates: Record<string, unknown> = {};

  if (username !== undefined) {
    const normalized = username.trim().toLowerCase();
    if (!/^[a-z0-9_.]{2,32}$/.test(normalized)) {
      set.status = 400;
      return { error: 'Username must be 2-32 characters using letters, numbers, underscores or periods.' };
    }
    const existing = await User.findByUsername(normalized);
    if (existing && existing.id !== app.botId) {
      set.status = 409;
      return { error: 'That username is already taken.' };
    }
    updates.username = normalized;
  }

  if (displayName !== undefined) {
    const trimmed = displayName.trim();
    if (trimmed.length > 32) {
      set.status = 400;
      return { error: 'Display name must be 32 characters or fewer.' };
    }
    updates.displayName = trimmed || null;
  }

  if (Object.keys(updates).length === 0) {
    set.status = 400;
    return { error: 'Nothing to update.' };
  }

  const updated = await User.updateById(app.botId, updates);
  if (!updated) { set.status = 404; return { error: 'Bot user not found' }; }
  return {
    bot: {
      id: updated.id,
      username: updated.username,
      displayName: updated.displayName ?? updated.username,
      avatar: updated.avatar,
      banner: updated.banner ?? null,
    },
  };
}, {
  body: t.Object({
    username: t.Optional(t.String({ maxLength: 32 })),
    displayName: t.Optional(t.String({ maxLength: 64 })),
  }),
})

// Upload the bot's avatar or banner image.
.post('/applications/:id/bot/:kind', async ({ headers, cookie, params, body, request, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  const kind = params.kind;
  if (kind !== 'avatar' && kind !== 'banner') { set.status = 404; return { error: 'Not found' }; }

  const app = await Application.findById(params.id);
  if (!app) { set.status = 404; return { error: 'Application not found' }; }
  if (app.ownerId !== user.id) { set.status = 403; return { error: 'Only the owner can edit the bot profile' }; }
  if (!app.botId) { set.status = 400; return { error: 'Enable the bot before editing its profile' }; }

  const botUser = await User.findById(app.botId);
  if (!botUser) { set.status = 404; return { error: 'Bot user not found' }; }

  const ip = getClientIP(request);
  const rateLimit = await checkRateLimit('upload', `${user.id}:${ip}`);
  if (!rateLimit.success) { set.status = 429; return { error: 'Upload rate limited', retryAfter: rateLimit.retryAfter }; }

  const { file } = body as { file?: File };
  if (!file) { set.status = 400; return { error: 'No file provided' }; }
  // Checked by its bytes. GIF banners get the animated cap; the limits are the
  // ones storage.upload applies too (src/lib/media/imageUploadLimits.ts).
  const sizes = { avatarMax: config.MAX_AVATAR_SIZE, bannerMax: config.MAX_BANNER_SIZE };
  const limitKind = kind === 'banner' ? 'banner' : 'avatar';
  if (file.size > imageUploadCeiling(limitKind, sizes)) { set.status = 413; return { error: imageTooLargeMessageFor(limitKind, sizes) }; }
  const data = Buffer.from(await file.arrayBuffer());
  const checked = checkImageUploadFor(data, limitKind, sizes);
  if (!checked.ok) { set.status = checked.status; return { error: checked.message }; }
  const image = { data, contentType: checked.contentType, ext: checked.ext };

  try {
    const current = kind === 'banner' ? botUser.banner : botUser.avatar;
    const result = await storage.upload({
      category: kind === 'banner' ? 'banners' : 'avatars',
      contentType: image.contentType,
      data: image.data,
      size: image.data.length,
      filename: `${kind}.${image.ext}`,
      userId: botUser.id,
      // The developer uploading is accountable, not the bot.
      scanUserId: user.id,
      ip,
    });
    await User.updateById(botUser.id, kind === 'banner' ? { banner: result.url } : { avatar: result.url });
    // Only delete the old image once the new one is saved, and only when it
    // provably lives under this bot's own prefix on our CDN.
    if (current && current !== result.url && isOwnedBotImageUrl(current, config.CDN_URL, kind, botUser.id)) {
      try { await storage.deleteByUrl(current); } catch { /* best-effort cleanup */ }
    }
    return { success: true, url: result.url };
  } catch (error: unknown) {
    if (error instanceof ContentBlockedError) { set.status = 403; return { error: error.message }; }
    if (error instanceof UploadRejectedError) { set.status = error.status; return { error: error.message }; }
    const message = error instanceof Error ? error.message : `Failed to upload ${kind}`;
    console.error(`Bot ${kind} upload error:`, error);
    set.status = 500;
    return { error: message };
  }
}, {
  body: t.Object({ file: t.File() }),
})

// Upload application icon.
.post('/applications/:id/icon', async ({ headers, cookie, params, body, request, set }) => {
  const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
  if (!user) { set.status = 401; return { error: authError || 'Unauthorized' }; }

  const app = await Application.findById(params.id);
  if (!app) { set.status = 404; return { error: 'Application not found' }; }
  if (app.ownerId !== user.id) { set.status = 403; return { error: 'Only the owner can edit the application' }; }

  const ip = getClientIP(request);
  const rateLimit = await checkRateLimit('upload', `${user.id}:${ip}`);
  if (!rateLimit.success) { set.status = 429; return { error: 'Upload rate limited', retryAfter: rateLimit.retryAfter }; }

  const { file } = body as { file?: File };
  if (!file) { set.status = 400; return { error: 'No file provided' }; }
  const image = await readImageUpload(file, config.MAX_AVATAR_SIZE);
  if (!image.ok) { set.status = 400; return { error: image.message }; }

  try {
    const result = await uploadAppAsset(app, 'icon', image, user.id, ip);
    await Application.updateById(app.id, { icon: result.url });
    void import('@/lib/services/appDirectory').then((m) => m.invalidateAppDirectory()).catch(() => {});
    return { success: true, url: result.url };
  } catch (error: unknown) {
    if (error instanceof ContentBlockedError) { set.status = 403; return { error: error.message }; }
    const message = error instanceof Error ? error.message : 'Failed to upload icon';
    console.error('App icon upload error:', error);
    set.status = 500;
    return { error: message };
  }
}, {
  body: t.Object({ file: t.File() }),
})

  // ─── Widget config (Social SDK widget editor backend) ──────────────────────
  .get('/applications/:id/widget', async ({ headers, cookie, params, set }) => {
    const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
    if ('error' in access) return access.error;
    const config = await WidgetConfig.findByApplication(params.id);
    return { widget: config ?? null };
  })
  .put('/applications/:id/widget', async ({ headers, cookie, params, body, set }) => {
    const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
    if ('error' in access) return access.error;
    if (!(await canManageApp(access.app, access.user.id))) { set.status = 403; return { error: 'You do not have permission to edit this application' }; }
    const b = body as { name?: string; surfaces?: unknown; sampleData?: unknown };
    if (jsonBytes(b.surfaces) > WIDGET_JSON_MAX_BYTES || jsonBytes(b.sampleData) > WIDGET_JSON_MAX_BYTES) {
      set.status = 413; return { error: 'Widget surfaces and sample data must each be 64 KB or less' };
    }
    const saved = await WidgetConfig.upsert(params.id, {
      ...(b.name !== undefined ? { name: b.name } : {}),
      ...(b.surfaces !== undefined ? { surfaces: b.surfaces as object } : {}),
      ...(b.sampleData !== undefined ? { sampleData: b.sampleData as object } : {}),
    });
    return { widget: saved };
  }, {
    body: t.Object({
      name: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
      surfaces: t.Optional(t.Any()),
      sampleData: t.Optional(t.Any()),
    }),
  })
  .post('/applications/:id/widget/publish', async ({ headers, cookie, params, set }) => {
    const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
    if ('error' in access) return access.error;
    if (!(await canManageApp(access.app, access.user.id))) { set.status = 403; return { error: 'You do not have permission to edit this application' }; }
    const config = await WidgetConfig.findByApplication(params.id);
    if (!config) { set.status = 404; return { error: 'No widget to publish' }; }
    const saved = await WidgetConfig.updateByApplication(params.id, {
      status: 'published', publishedAt: new Date(), version: (config.version ?? 1) + 1,
    });
    return { widget: saved };
  })
  .post('/applications/:id/widget/unpublish', async ({ headers, cookie, params, set }) => {
    const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
    if ('error' in access) return access.error;
    if (!(await canManageApp(access.app, access.user.id))) { set.status = 403; return { error: 'You do not have permission to edit this application' }; }
    const saved = await WidgetConfig.updateByApplication(params.id, { status: 'draft' });
    return { widget: saved };
  })
  .delete('/applications/:id/widget', async ({ headers, cookie, params, set }) => {
    const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
    if ('error' in access) return access.error;
    if (!(await canManageApp(access.app, access.user.id))) { set.status = 403; return { error: 'You do not have permission to edit this application' }; }
    await WidgetConfig.deleteByApplication(params.id);
    return { success: true };
  })
  // Old App Discovery URL: now the App Directory (listed apps only, public fields only).
  .get('/discoverable-apps', ({ query, request, set }) => discoverableAppsAlias(query as Record<string, unknown>, request, set))
  // ─── 1:1 list alias (List Application Widget Configs) ──────────────────────
  .get('/applications/:id/widget-configs', async ({ headers, cookie, params, set }) => {
    const access = await requireAppAccess(headers, cookie as Record<string, { value?: unknown }>, params.id, set);
    if ('error' in access) return access.error;
    const config = await WidgetConfig.findByApplication(params.id);
    return { configs: config ? [{
      application_id: config.applicationId,
      config_id: config.id,
      display_name: config.name,
      surfaces: config.surfaces,
      resolved_assets: config.resolvedAssets ?? [],
      status: config.status,
      published_at: config.publishedAt ?? null,
      updated_at: config.updatedAt ?? null,
    }] : [] };
  });

/** Legacy discoverable-apps response ({ apps }) backed by the App Directory. */
async function discoverableAppsAlias(query: Record<string, unknown>, request: Request, set: { status?: number | string }) {
  if (!(await checkRateLimit('appDirectory', getClientIP(request))).success) { set.status = 429; return { error: 'Too many requests' }; }
  const search = typeof query.search === 'string' ? query.search.slice(0, 100) : '';
  const { listDirectoryApps } = await import('@/lib/services/appDirectory');
  const page = await listDirectoryApps({ search, limit: 48 });
  return { apps: page.items };
}

/**
 * GET /oauth2/authorize for API callers (JSON: the app, scopes and validated
 * redirect URI for the consent page); browsers are sent to the consent page.
 * Shared by /api/oauth2/authorize and its /api/v10 alias.
 */
export async function oauthAuthorizeInfo(
  query: Record<string, unknown>,
  headers: Record<string, string | undefined>,
  set: { status?: number | string },
) {
  const accept = headers['accept'] || '';
  if (accept.includes('text/html')) {
    const searchParams = new URLSearchParams();
    for (const [key, val] of Object.entries(query)) {
      if (val !== undefined) searchParams.append(key, String(val));
    }
    return new Response(null, { status: 302, headers: { Location: `/oauth2/authorize?${searchParams.toString()}` } });
  }

  const clientId = typeof query.client_id === 'string' ? query.client_id : '';
  const { Application } = await import('@/lib/models');
  const app = clientId ? await Application.findOne({ clientId }) : null;
  if (!app) {
    set.status = 404;
    return { error: 'Unknown application' };
  }

  // Only ever hand back a redirect URI the app registered (and that uses a
  // safe scheme), so the consent page can never be turned into an open
  // redirect or a javascript: URL.
  const redirect = resolveRedirectUri(query.redirect_uri as string | undefined, app.redirectUris);
  if (!redirect.ok) {
    set.status = 400;
    return { error: 'invalid_redirect_uri', message: 'redirect_uri is not registered for this application' };
  }

  // Read-only: the bot user is provisioned by the authenticated POST that
  // actually installs it, never by this unauthenticated lookup.
  const scopes = (typeof query.scope === 'string' ? query.scope : '').split(' ').filter(Boolean);

  // The URL's permissions in Serika numbering (snowflake-format apps build
  // their links with Discord bit numbers), so the consent page shows and
  // grants the right flags.
  const permissions = parsePermissionsParam(query.permissions, permissionNumberingOf(app));

  return {
    application: {
      id: app.id,
      name: app.name,
      icon: app.icon || null,
      description: app.description,
      // Official apps ("Made by SerikaCord") always show as verified.
      verified: showsVerified(app),
      official: app.official === true,
    },
    scopes,
    redirect_uri: redirect.uri,
    permissions: permissions === null ? null : permissions.toString(),
  };
}

// Token and revoke endpoints: real grants backed by src/lib/services/oauth2Tokens.ts
// (one-time codes, hashed tokens, refresh rotation, client_credentials for
// the app owner). Clients authenticate with client_id/client_secret in the
// body or HTTP Basic, like Discord.
export async function oauthTokenEndpoint(body: unknown, headers: Record<string, string | undefined>, set: { status?: number | string }, ip: string) {
  const limited = await checkRateLimit('oauthToken', ip);
  if (!limited.success) { set.status = 429; return { error: 'rate_limited', retry_after: limited.retryAfter ?? 1 }; }
  const { handleTokenRequest } = await import('@/lib/services/oauth2Tokens');
  const r = await handleTokenRequest(body, headers.authorization, VALID_OAUTH_SCOPES);
  set.status = r.status;
  return r.body;
}

export async function oauthRevokeEndpoint(body: unknown, headers: Record<string, string | undefined>, set: { status?: number | string }, ip: string) {
  const limited = await checkRateLimit('oauthToken', ip);
  if (!limited.success) { set.status = 429; return { error: 'rate_limited', retry_after: limited.retryAfter ?? 1 }; }
  const { handleRevokeRequest } = await import('@/lib/services/oauth2Tokens');
  const r = await handleRevokeRequest(body, headers.authorization);
  set.status = r.status;
  return r.body;
}

export const oauth2Routes = new Elysia({ prefix: '/oauth2' })
  .post('/token', async ({ body, headers, set, request }) => oauthTokenEndpoint(body, headers, set, getClientIP(request)))

  .get('/authorize', async ({ query, set, headers }) => oauthAuthorizeInfo(query as Record<string, unknown>, headers, set))

  .post('/token/revoke', async ({ body, headers, set, request }) => oauthRevokeEndpoint(body, headers, set, getClientIP(request)))

  .post('/authorize', async ({ headers, cookie, query, body, set }) => {
    const { user, error: authError } = await getAuth(headers, cookie as Record<string, { value?: unknown }>);
    if (!user) {
      set.status = 401;
      return { error: authError || 'Unauthorized' };
    }
    // Each approval issues a code or token: bounded per user.
    const authorizeLimit = await checkRateLimit('oauthAuthorize', user.id);
    if (!authorizeLimit.success) { set.status = 429; return { error: 'Too many requests', retryAfter: authorizeLimit.retryAfter }; }

    const payload = body as { client_id?: string; serverId?: string; permissions?: string; permissions_numbering?: string; scopes?: string[]; redirect_uri?: string; state?: string; response_type?: string; code_challenge?: string; code_challenge_method?: string; nonce?: string };
    const clientId = payload.client_id || (query.client_id as string);
    const serverId = payload.serverId;
    let requestedPermissions = parsePermissionsParam(payload.permissions);
    if (requestedPermissions === null) {
      set.status = 400;
      return { error: 'invalid_permissions' };
    }
    const requestedScopes = payload.scopes || (query.scope as string || '').split(' ').filter(Boolean);
    const requestedRedirectUri = payload.redirect_uri || (query.redirect_uri as string);
    const state = payload.state || (query.state as string);
    const responseType = payload.response_type || (query.response_type as string) || 'code';
    // PKCE (S256 only); never silently ignored.
    const { parsePkceChallenge, userGrantScopes } = await import('@/lib/oauth/scopes');
    const pkce = parsePkceChallenge(payload.code_challenge ?? query.code_challenge, payload.code_challenge_method ?? query.code_challenge_method);
    if (!pkce.ok) { set.status = 400; return { error: 'invalid_request', message: pkce.error }; }
    if (pkce.challenge && responseType === 'token') { set.status = 400; return { error: 'invalid_request', message: 'PKCE applies to response_type=code only' }; }

    if (!clientId) {
      set.status = 400;
      return { error: 'Missing client_id' };
    }

    // Validate scopes
    for (const scope of requestedScopes) {
      if (!VALID_OAUTH_SCOPES.has(scope)) {
        set.status = 400;
        return { error: 'invalid_scope', message: `Unknown scope: ${scope}` };
      }
    }
    // What a user-consented token may carry (applications.commands.update is
    // client_credentials-only; bot / webhook.incoming act at install time).
    const userScopes = userGrantScopes(requestedScopes);
    if (!userScopes.ok) { set.status = 400; return { error: 'invalid_scope', message: `Scope '${userScopes.scope}' is only available with the client_credentials grant` }; }
    // Check scope dependencies
    for (const scope of requestedScopes) {
      const deps = SCOPE_DEPENDENCIES[scope];
      if (deps) {
        for (const dep of deps) {
          if (!requestedScopes.includes(dep)) {
            set.status = 400;
            return { error: 'invalid_scope', message: `Scope '${scope}' requires '${dep}'` };
          }
        }
      }
    }

    const { Application, User, ServerMember, Server, Role, AuthorizedApp } = await import('@/lib/models');

    const app = await Application.findOne({ clientId });
    if (!app) {
      set.status = 404;
      return { error: 'Unknown application' };
    }
    // The consent page sends Serika numbering (it converted the URL value via
    // GET /oauth2/authorize); a raw URL value follows the app's numbering.
    if (payload.permissions_numbering !== 'serika') {
      requestedPermissions = parsePermissionsParam(payload.permissions, permissionNumberingOf(app)) ?? 0n;
    }

    const redirect = resolveRedirectUri(requestedRedirectUri, app.redirectUris);
    if (!redirect.ok) {
      set.status = 400;
      return { error: 'invalid_redirect_uri', message: 'redirect_uri is not registered for this application' };
    }
    const redirectUri = redirect.uri;

    // Like Discord: a private bot (Public Bot off) can only be added by its
    // owner or team. Checked before anything is recorded.
    if (requestedScopes.includes('bot') && app.botPublic === false && app.ownerId !== user.id
      && !(app.teamId && await isTeamMember(app.teamId, user.id))) {
      set.status = 403;
      return { error: 'This bot is private. Only its owner can add it to a server.' };
    }

    // Rows carry the app id; legacy rows (no id yet) are matched by name once.
    const byName = await AuthorizedApp.findOne({ userId: user.id, name: app.name });
    const existingAuth = (await AuthorizedApp.findOne({ userId: user.id, applicationId: app.id }))
      ?? (byName && !byName.applicationId ? byName : null);
    if (existingAuth) {
      const mergedScopes = Array.from(new Set([...(existingAuth.scopes || []), ...requestedScopes]));
      await AuthorizedApp.updateById(existingAuth.id, {
        scopes: mergedScopes,
        applicationId: existingAuth.applicationId ?? app.id,
        lastUsedAt: new Date(),
      });
    } else {
      await AuthorizedApp.create({
        userId: user.id,
        name: app.name,
        description: app.description || '',
        icon: app.icon || '',
        scopes: requestedScopes,
        applicationId: app.id,
        lastUsedAt: new Date(),
      });
    }

    let botAdded = false;

    if (requestedScopes.includes('bot')) {
      if (!serverId) {
        set.status = 400;
        return { error: 'bot scope requires serverId' };
      }

      let currentApp = app;
      if (!currentApp.botId || !currentApp.botToken) {
        const { ensureBotProvisioned } = await import('@/lib/services/appIdentity');
        currentApp = await ensureBotProvisioned(app);
      }

      const botUser = currentApp.botId ? await User.findById(currentApp.botId) : null;
      if (!botUser) {
        set.status = 400;
        return { error: 'Application bot user not found' };
      }

      const targetServer = await Server.findById(serverId);
      if (!targetServer) {
        set.status = 404;
        return { error: 'Target server not found' };
      }

      const userMembership = await ServerMember.findOne({ serverId, userId: user.id });
      if (!userMembership && targetServer.ownerId !== user.id) {
        set.status = 403;
        return { error: 'You must be a member of the server' };
      }

      const isServerOwner = targetServer.ownerId === user.id;
      const serverRoles = await Role.find({ serverId });
      const callerRoleIds = new Set(userMembership?.roles || []);
      const memberRoles = serverRoles.filter(r => callerRoleIds.has(r.id) || r.isDefault);
      let userPerms = 0n;
      for (const role of memberRoles) {
        try { userPerms |= BigInt(role.permissions || '0'); } catch { /* malformed role bits */ }
      }
      const PERM_ADMINISTRATOR = 1n << 3n;
      const PERM_MANAGE_SERVER = 1n << 5n;
      const callerIsAdmin = (userPerms & PERM_ADMINISTRATOR) !== 0n;
      const hasPermission = isServerOwner || (!!userMembership && (callerIsAdmin || (userPerms & PERM_MANAGE_SERVER) !== 0n));

      if (!hasPermission) {
        set.status = 403;
        return { error: 'You do not have permission to add bots to this server' };
      }

      let botMembership = await ServerMember.findOne({ serverId, userId: botUser.id });
      if (!botMembership) {
        const everyoneRole = await Role.findOne({ serverId, isDefault: true });
        const highestPosition = serverRoles.reduce((max, r) => Math.max(max, r.position ?? 0), 0);

        // A member can only hand the bot permissions they hold themselves, and
        // the bot's role goes just below their own top role (owner/admins:
        // top of the list, as before).
        const permissions = clampBotPermissions(requestedPermissions, userPerms, isServerOwner);
        let botPosition = highestPosition + 1;
        if (!isServerOwner && !callerIsAdmin) {
          const callerTop = serverRoles
            .filter(r => callerRoleIds.has(r.id) && !r.isDefault)
            .reduce((max, r) => Math.max(max, r.position ?? 0), 0);
          botPosition = Math.max(1, callerTop);
          // Shift the caller's top role and everything above it up by one.
          for (const r of serverRoles) {
            if (!r.isDefault && (r.position ?? 0) >= botPosition) {
              await Role.updateById(r.id, { position: (r.position ?? 0) + 1 });
            }
          }
        }

        const botRole = await Role.create({
          serverId,
          name: botUser.username,
          position: botPosition,
          permissions: String(permissions),
          managed: true,
          hoist: false,
          mentionable: false,
          color: 3447003,
        });

        const botRolesList = [everyoneRole.id, botRole.id];
        botMembership = await ServerMember.create({
          serverId,
          userId: botUser.id,
          roles: botRolesList,
          joinedAt: new Date(),
        });

        await adjustServerMemberCount(serverId, 1);

        // The new bot must show up in this server's gateway audiences right away.
        void import('@/lib/services/gatewayAudience').then((m) => m.invalidateServerAudience(serverId)).catch(() => {});
        const { emitGuildCreate } = await import('@/lib/services/gatewayEvents');
        const guildEvents = await import('@/lib/services/guildGatewayEvents');

        // The bot's managed role, its GUILD_MEMBER_ADD (the full member, which
        // also adds the guild to the bot's session) and GUILD_INTEGRATIONS_UPDATE.
        await guildEvents.emitRoleCreate(serverId, botRole.id);
        await guildEvents.emitMemberAdd(serverId, botUser.id);
        void guildEvents.emitGuildIntegrationsUpdate(serverId);

        // The same full GUILD_CREATE a bot gets after READY. Like Discord, the
        // member list only goes to apps with the privileged GUILD_MEMBERS
        // intent; everyone else gets just the bot.
        const { buildGuildCreate } = await import('@/lib/gateway/guildPayload');
        const guildCreatePayload = await buildGuildCreate(serverId, {
          botId: botUser.id,
          intents: allowedPrivilegedIntents(app) & INTENT.GUILD_MEMBERS,
          largeThreshold: 250,
        });
        if (guildCreatePayload) {
          await emitGuildCreate({
            guildId: serverId,
            targetBotId: botUser.id,
            guild: guildCreatePayload,
          });
        }

        botAdded = true;
      }
    }

    if (redirectUri) {
      // Real grants (src/lib/services/oauth2Tokens.ts): the code is one-time,
      // bound to this app, user, scope set and redirect URI; the implicit
      // token is stored hashed and works as a Bearer token on /api/v10.
      const { issueAuthorizationCode, mintToken } = await import('@/lib/services/oauth2Tokens');
      const grantScopes = userScopes.scopes;
      let callbackUrl = redirectUri;
      try {
        if (responseType === 'token') {
          const issued = await mintToken({ applicationId: app.id, userId: user.id, scopes: grantScopes, grantType: 'implicit', withRefresh: false });
          const frag = new URLSearchParams({ access_token: issued.access_token, token_type: 'Bearer', expires_in: String(issued.expires_in), scope: issued.scope });
          if (state) frag.set('state', state);
          callbackUrl = `${redirectUri.split('#')[0]}#${frag.toString()}`;
        } else {
          const { parseNonce } = await import('@/lib/oauth/oidc');
          const code = await issueAuthorizationCode({
            applicationId: app.id, userId: user.id, scopes: grantScopes, redirectUri: requestedRedirectUri ? redirectUri : null, codeChallenge: pkce.challenge,
            nonce: parseNonce(payload.nonce ?? query.nonce), authTime: Math.floor(Date.now() / 1000),
          });
          const params: Record<string, string> = { code };
          if (state) params.state = state;
          callbackUrl = appendQuery(redirectUri, params);
        }
      } catch (err) {
        console.error('[oauth2] grant failed:', (err as Error)?.message ?? err);
        set.status = 503;
        return { error: 'temporarily_unavailable' };
      }
      return { redirect: callbackUrl };
    }

    return { success: true, botAdded };
  })

  // Old App Discovery URL (it was mounted here by mistake, so the UI's
  // /api/developers/discoverable-apps call 404'd). Kept as an alias.
  .get('/discoverable-apps', ({ query, request, set }) => discoverableAppsAlias(query as Record<string, unknown>, request, set));
