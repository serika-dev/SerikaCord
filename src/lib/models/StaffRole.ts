import { eq, sql } from 'drizzle-orm';
import { db, schema, type DB } from '../db/postgres';
import { isStaffUserWith, resolveUserStaffAccess } from '../staff/directory';
import {
  hasStaffPermission, normalizeStaffPermissions, privilegedBadgeMutationError,
  sameStaffAuthoritySnapshot, staffUnbanError,
  type StaffAccess, type StaffIdentity, type StaffRole as StaffRoleData,
} from '../staff/permissions';

type Transaction = Parameters<Parameters<DB['transaction']>[0]>[0];
type Reader = DB | Transaction;
type StoredRole = typeof schema.staffRoles.$inferSelect;

export class StaffMutationError extends Error {
  constructor(message: string, public readonly status: 400 | 403 | 404 | 409 = 403) {
    super(message);
  }
}

function toRole(role: StoredRole): StaffRoleData {
  return { ...role, permissions: normalizeStaffPermissions(role.permissions) };
}

/**
 * Local staff roles. Staff are managed on serika.moe now (src/lib/staff/directory.ts);
 * these rows are only read as the fallback before the directory first loads.
 */
async function rolesForUser(userId: string, reader: Reader = db): Promise<StaffRoleData[]> {
  const rows = await reader.select({ role: schema.staffRoles }).from(schema.staffRoleAssignments)
    .innerJoin(schema.staffRoles, eq(schema.staffRoles.id, schema.staffRoleAssignments.roleId))
    .where(eq(schema.staffRoleAssignments.userId, userId));
  return rows.map(({ role }) => toRole(role));
}

async function actorAccess(tx: Transaction, actorId: string): Promise<StaffAccess> {
  // Serialize staff-sensitive changes (unbans, privileged badges) per platform.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('serikacord:staff_configuration'))`);
  const [actor] = await tx.select().from(schema.users).where(eq(schema.users.id, actorId)).limit(1).for('update');
  if (!actor || actor.isBanned) throw new StaffMutationError('Staff access no longer available');
  return resolveUserStaffAccess(actor, () => rolesForUser(actorId, tx));
}

export const StaffRole = {
  rolesForUser,
  async unban(actorId: string, targetId: string) {
    return db.transaction(async (tx) => {
      const access = await actorAccess(tx, actorId);
      const [target] = await tx.select().from(schema.users).where(eq(schema.users.id, targetId)).limit(1).for('update');
      if (!target) throw new StaffMutationError('User not found', 404);
      const targetIsStaff = !access.isSuperAdmin && await isStaffUserWith(target, () => rolesForUser(targetId, tx));
      const error = staffUnbanError(access, targetIsStaff);
      if (error) throw new StaffMutationError(error);
      await tx.update(schema.users).set({ isBanned: false, banReason: null, banSource: null, updatedAt: new Date() })
        .where(eq(schema.users.id, targetId));
    });
  },
  async changeBadges(
    actorId: string,
    expected: StaffIdentity & { id: string },
    requestedBadges: string[],
    manualBadges: string[],
    staffUpdate: Pick<StaffIdentity, 'isStaff' | 'staffRole'>,
  ) {
    return db.transaction(async (tx) => {
      const access = await actorAccess(tx, actorId);
      if (!hasStaffPermission(access, 'badges.manage')) throw new StaffMutationError('Badge management permission required');
      const [target] = await tx.select().from(schema.users).where(eq(schema.users.id, expected.id)).limit(1).for('update');
      if (!target) throw new StaffMutationError('User not found', 404);
      if (!sameStaffAuthoritySnapshot(expected, target)) {
        throw new StaffMutationError('This account changed while you were editing. Reload it before saving again.', 409);
      }
      const error = privilegedBadgeMutationError(actorId, access, target, { ...target, ...staffUpdate, badges: requestedBadges });
      if (error) throw new StaffMutationError(error);
      const [updated] = await tx.update(schema.users).set({ ...staffUpdate, badges: manualBadges, updatedAt: new Date() })
        .where(eq(schema.users.id, target.id)).returning();
      await tx.insert(schema.adminLogs).values({
        adminId: actorId, action: 'edit_badges', targetType: 'user', targetId: target.id,
        details: { oldBadges: target.badges, newBadges: requestedBadges, staffUpdate },
      });
      return updated;
    });
  },
};
