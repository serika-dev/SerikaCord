import { User } from '../models/User';
import { AdminLog } from '../models/AdminLog';
import { StaffRole } from '../models/StaffRole';
import { checkRateLimit } from '../security';
import { isStaffUserWith, resolveUserStaffAccess } from '../staff/directory';
import { hasStaffPermission, type StaffIdentity, type StaffPermission } from '../staff/permissions';

/** Missing additive tables mean no custom grants; other database errors fail closed. */
export function isMissingStaffTable(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const dbError = error as { code?: string; cause?: unknown };
  return dbError.code === '42P01' || (!!dbError.cause && isMissingStaffTable(dbError.cause));
}

/** Local role grants, only read as the fallback before the serika.moe staff directory first loads. */
async function legacyRoles(userId: string) {
  try {
    return await StaffRole.rolesForUser(userId);
  } catch (error) {
    if (isMissingStaffTable(error)) return [];
    throw error;
  }
}

/** Staff access from the serika.moe staff directory (src/lib/staff/directory.ts). Banned accounts get none. */
export async function getUserStaffAccess(user: StaffIdentity & { id: string }) {
  return resolveUserStaffAccess(user, () => legacyRoles(user.id));
}

/** Whether the account is staff at all, ban or not. Staff accounts are protected from bans and automatic strikes. */
export async function isStaffUser(user: StaffIdentity & { id: string }) {
  return isStaffUserWith(user, () => legacyRoles(user.id));
}

/** Re-read identity and assignments on every request, never trust cached JWT grants. */
export async function getStaffAuth(
  headers: Record<string, string | undefined>,
  cookie: Record<string, { value?: unknown }>,
  requiredPermission?: StaffPermission,
) {
  const { authenticateRequest } = await import('./auth');
  const token = cookie.auth_token?.value;
  const { user, error } = await authenticateRequest(headers.authorization ?? null,
    typeof token === 'string' ? { auth_token: token } : {});
  if (!user) return { user: null, error: error || 'Unauthorized', isAdmin: false, status: 401 as const };
  const freshUser = await User.findById(user.id);
  if (!freshUser) return { user: null, error: 'User not found', isAdmin: false, status: 401 as const };
  if (freshUser.isBanned) return { user: null, error: 'Account banned', isAdmin: false, status: 403 as const };

  const rateLimit = await checkRateLimit('admin', `admin:${freshUser.id}`);
  if (!rateLimit.success) return { user: null, error: 'Rate limited', isAdmin: false, status: 429 as const };
  const access = await getUserStaffAccess(freshUser);
  if (requiredPermission && !hasStaffPermission(access, requiredPermission)) {
    await AdminLog.create({
      adminId: freshUser.id, action: 'update_settings', targetType: 'platform', targetId: 'admin_panel',
      details: { denied: true, reason: 'insufficient_privileges', requiredPermission },
    }).catch(() => {});
    return { user: null, error: 'Staff permission required', isAdmin: false, status: 403 as const, access };
  }
  return { user: freshUser, error: null, isAdmin: access.permissions.length > 0, status: 200 as const, access };
}
