/**
 * Serika staff directory client (product key `serikacord`).
 *
 * serika.moe decides who is SerikaCord staff (Admin → Staff at
 * https://serika.moe/admin/staff). This module fetches that list, caches it
 * for a minute and keeps the last good copy for up to a day when serika.moe
 * can't be reached. Only when no list has ever loaded in this process (or
 * SERIKA_STAFF_KEY is unset) do callers fall back to the old local sources
 * (users.is_staff / staff_role, staff badges, staff_role_assignments), so an
 * outage or missing config never locks everyone out. Once a list has loaded,
 * it is the only source.
 */
import { config } from '../config';
import {
  STAFF_PERMISSIONS, isLegacyStaffAccount, isLegacySuperAdmin, normalizeStaffPermissions, resolveStaffAccess,
  type StaffAccess, type StaffIdentity, type StaffRole,
} from './permissions';

export const STAFF_DIRECTORY_PRODUCT = 'serikacord';
export const STAFF_DIRECTORY_DEFAULT_URL = `https://serika.moe/api/internal/staff/${STAFF_DIRECTORY_PRODUCT}`;
export const STAFF_MANAGEMENT_URL = 'https://serika.moe/admin/staff';
export const STAFF_MANAGED_ELSEWHERE_MESSAGE = 'Staff are managed on serika.moe';

export const STAFF_DIRECTORY_FRESH_MS = 60_000;
export const STAFF_DIRECTORY_STALE_MS = 24 * 60 * 60_000;
const FETCH_TIMEOUT_MS = 5_000;
/** After a failed fetch, wait this long before trying again (requests use the stale list or the fallback meanwhile). */
const RETRY_AFTER_FAILURE_MS = 15_000;

export interface DirectoryStaffEntry {
  accountsId: string;
  username: string | null;
  roles: string[];
  permissions: string[];
}

export interface StaffDirectorySnapshot {
  roles: Record<string, string[]>;
  /** Keyed by SerikaCord user id: the Serika Account id run through mongoIdToUUID, lowercased. */
  staff: Map<string, DirectoryStaffEntry>;
  generatedAt: string;
  loadedAt: number;
}

export type StaffDirectoryState =
  | { status: 'ready'; snapshot: StaffDirectorySnapshot }
  /** A list loaded once, but the last good copy is over 24 h old and serika.moe still can't be reached: nobody is staff. */
  | { status: 'expired' }
  /** No list has ever loaded in this process (or no key): use the legacy staff check. */
  | { status: 'unavailable' };

export interface StaffDirectoryOptions {
  key?: string;
  url?: string;
  fetch?: typeof fetch;
  now?: () => number;
  warn?: (message: string) => void;
}

export interface StaffDirectory {
  getState(): Promise<StaffDirectoryState>;
  /** `undefined` = directory unavailable (fallback), `null` = not staff. */
  getStaffAccess(accountsIdOrUserId: string): Promise<{ roles: string[]; permissions: string[] } | null | undefined>;
}

/** Same conversion as mongoIdToUUID in services/auth.ts: right-pad the 24-hex id with zeros into a UUID. */
export function accountsIdToUserId(accountsId: string): string | null {
  const hex = accountsId.trim().toLowerCase();
  if (!/^[0-9a-f]{24}$/.test(hex)) return null;
  const padded = hex.padEnd(32, '0');
  return `${padded.slice(0, 8)}-${padded.slice(8, 12)}-${padded.slice(12, 16)}-${padded.slice(16, 20)}-${padded.slice(20, 32)}`;
}

function toUserIdKey(id: string): string | null {
  const converted = accountsIdToUserId(id);
  if (converted) return converted;
  const lowered = id.trim().toLowerCase();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(lowered) ? lowered : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** Validates a directory response. Returns null for anything that isn't a usable list. */
export function parseStaffDirectory(body: unknown, loadedAt: number): StaffDirectorySnapshot | null {
  if (!body || typeof body !== 'object') return null;
  const data = body as { product?: unknown; roles?: unknown; staff?: unknown; generatedAt?: unknown };
  if (data.product !== undefined && data.product !== STAFF_DIRECTORY_PRODUCT) return null;
  if (!Array.isArray(data.staff)) return null;
  const roles: Record<string, string[]> = {};
  if (data.roles && typeof data.roles === 'object' && !Array.isArray(data.roles)) {
    for (const [name, permissions] of Object.entries(data.roles as Record<string, unknown>)) roles[name] = stringList(permissions);
  }
  const staff = new Map<string, DirectoryStaffEntry>();
  for (const row of data.staff as unknown[]) {
    if (!row || typeof row !== 'object') continue;
    const item = row as { accountsId?: unknown; username?: unknown; roles?: unknown; permissions?: unknown };
    if (typeof item.accountsId !== 'string') continue;
    const userId = accountsIdToUserId(item.accountsId);
    if (!userId) continue;
    staff.set(userId, {
      accountsId: item.accountsId.toLowerCase(),
      username: typeof item.username === 'string' ? item.username : null,
      roles: stringList(item.roles),
      permissions: stringList(item.permissions),
    });
  }
  return { roles, staff, generatedAt: typeof data.generatedAt === 'string' ? data.generatedAt : new Date(loadedAt).toISOString(), loadedAt };
}

export function createStaffDirectory(options: StaffDirectoryOptions = {}): StaffDirectory {
  const key = options.key?.trim() || '';
  const url = options.url?.trim() || STAFF_DIRECTORY_DEFAULT_URL;
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(`[staff-directory] ${message}`));
  const warned = new Set<string>();
  const warnOnce = (id: string, message: string) => {
    if (warned.has(id)) return;
    warned.add(id);
    warn(message);
  };

  let snapshot: StaffDirectorySnapshot | null = null;
  let lastFailureAt = Number.NEGATIVE_INFINITY;
  let inflight: Promise<void> | null = null;

  async function refresh() {
    const fetcher = options.fetch ?? fetch;
    try {
      const response = await fetcher(url, {
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        cache: 'no-store',
      });
      if (!response.ok) throw new Error(response.status === 401 ? 'serika.moe rejected SERIKA_STAFF_KEY (401)' : `HTTP ${response.status}`);
      const parsed = parseStaffDirectory(await response.json(), now());
      if (!parsed) throw new Error('unexpected response shape');
      snapshot = parsed;
      lastFailureAt = Number.NEGATIVE_INFINITY;
      warned.delete('refresh-failed');
    } catch (error) {
      lastFailureAt = now();
      const reason = error instanceof Error ? error.message : 'unknown error';
      warnOnce('refresh-failed', snapshot
        ? `Could not refresh the staff list (${reason}); using the last good copy for up to 24 h.`
        : `Could not load the staff list (${reason}); using the local staff settings until it loads.`);
    }
  }

  async function getState(): Promise<StaffDirectoryState> {
    if (!key) {
      warnOnce('no-key', 'SERIKA_STAFF_KEY is not set; using the local staff settings.');
      return { status: 'unavailable' };
    }
    if (snapshot && now() - snapshot.loadedAt < STAFF_DIRECTORY_FRESH_MS) return { status: 'ready', snapshot };
    if (now() - lastFailureAt >= RETRY_AFTER_FAILURE_MS) {
      inflight ??= refresh().finally(() => { inflight = null; });
      await inflight;
    }
    if (snapshot && now() - snapshot.loadedAt < STAFF_DIRECTORY_STALE_MS) return { status: 'ready', snapshot };
    if (snapshot) {
      warnOnce('expired', 'The last good staff list is over 24 h old and serika.moe still cannot be reached; nobody has staff access until it loads.');
      return { status: 'expired' };
    }
    return { status: 'unavailable' };
  }

  return {
    getState,
    async getStaffAccess(accountsIdOrUserId) {
      const state = await getState();
      if (state.status === 'unavailable') return undefined;
      if (state.status === 'expired') return null;
      const userId = toUserIdKey(accountsIdOrUserId);
      const entry = userId ? state.snapshot.staff.get(userId) : undefined;
      return entry ? { roles: [...entry.roles], permissions: [...entry.permissions] } : null;
    },
  };
}

/** `'*'` grants every permission. */
export function hasDirectoryPermission(access: { permissions: readonly string[] } | null | undefined, permission: string): boolean {
  return !!access && (access.permissions.includes('*') || access.permissions.includes(permission));
}

export function directoryEntryForUser(snapshot: StaffDirectorySnapshot, userId: string): DirectoryStaffEntry | null {
  const key = toUserIdKey(userId);
  return (key && snapshot.staff.get(key)) || null;
}

const EMPTY_DIRECTORY_ACCESS: StaffAccess = { permissions: [], isSuperAdmin: false, roles: [], source: 'directory' };

/** Map a directory entry onto SerikaCord's access model: `*` = super-admin, otherwise the listed permissions. */
export function directoryStaffAccess(snapshot: StaffDirectorySnapshot, entry: DirectoryStaffEntry | null, isBanned?: boolean | null): StaffAccess {
  if (isBanned || !entry) return { ...EMPTY_DIRECTORY_ACCESS, permissions: [], roles: [] };
  const isSuperAdmin = entry.permissions.includes('*');
  const roles: StaffRole[] = entry.roles.map((name) => {
    const granted = snapshot.roles[name] ?? [];
    return {
      id: `serika:${name}`,
      name,
      description: '',
      permissions: granted.includes('*') ? [...STAFF_PERMISSIONS] : normalizeStaffPermissions(granted),
      createdAt: snapshot.generatedAt,
      updatedAt: snapshot.generatedAt,
    };
  });
  return {
    permissions: isSuperAdmin ? [...STAFF_PERMISSIONS] : normalizeStaffPermissions(entry.permissions),
    isSuperAdmin,
    roles,
    source: 'directory',
  };
}

type LegacyRoles = () => Promise<StaffRole[]>;

/** Staff access for a user: the directory when it has loaded, the legacy columns/roles only before that. */
export async function resolveUserStaffAccess(
  user: StaffIdentity & { id: string },
  legacyRoles: LegacyRoles,
  directory: StaffDirectory = getStaffDirectory(),
): Promise<StaffAccess> {
  const state = await directory.getState();
  if (state.status === 'expired') return { ...EMPTY_DIRECTORY_ACCESS, permissions: [], roles: [] };
  if (state.status === 'ready') return directoryStaffAccess(state.snapshot, directoryEntryForUser(state.snapshot, user.id), user.isBanned);
  const roles = user.isBanned || isLegacySuperAdmin(user) ? [] : await legacyRoles();
  return { ...resolveStaffAccess(user, roles), source: 'legacy' };
}

/** Whether someone is staff at all (whatever their permissions), ignoring a ban: used to protect staff accounts. */
export async function isStaffUserWith(
  user: StaffIdentity & { id: string },
  legacyRoles: LegacyRoles,
  directory: StaffDirectory = getStaffDirectory(),
): Promise<boolean> {
  const state = await directory.getState();
  if (state.status === 'expired') return false;
  if (state.status === 'ready') return !!directoryEntryForUser(state.snapshot, user.id);
  return isLegacyStaffAccount(user, isLegacySuperAdmin(user) ? [] : await legacyRoles());
}

/** Directory staff roles for display (e.g. the admin user details), or undefined while the legacy fallback applies. */
export async function directoryStaffRoles(userId: string, directory: StaffDirectory = getStaffDirectory()): Promise<string[] | null | undefined> {
  const state = await directory.getState();
  if (state.status === 'unavailable') return undefined;
  if (state.status === 'expired') return null;
  return directoryEntryForUser(state.snapshot, userId)?.roles ?? null;
}

// One client per process, shared by the Bun and Next copies of this module.
const shared = globalThis as unknown as { __serikaStaffDirectory?: StaffDirectory };

export function getStaffDirectory(): StaffDirectory {
  if (!shared.__serikaStaffDirectory) {
    shared.__serikaStaffDirectory = createStaffDirectory({
      key: config.SERIKA_STAFF_KEY,
      url: config.SERIKA_STAFF_URL,
    });
  }
  return shared.__serikaStaffDirectory;
}

/** Contract helper: `{ roles, permissions }` for a Serika Account id, `null` if not staff, `undefined` while unavailable. */
export function getStaffAccess(accountsId: string) {
  return getStaffDirectory().getStaffAccess(accountsId);
}
