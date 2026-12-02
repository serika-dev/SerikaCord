import { describe, expect, test } from 'bun:test';
import {
  STAFF_PERMISSIONS, hasStaffPermission, isLegacyStaffAccount, isLegacySuperAdmin,
  normalizeStaffPermissions, privilegedBadgeMutationError, resolveStaffAccess,
  sameStaffAuthoritySnapshot, staffUnbanError,
  type StaffPermission, type StaffRole,
} from '../src/lib/staff/permissions';

function role(id: string, permissions: StaffPermission[]): StaffRole {
  return { id, name: id, description: '', permissions, createdAt: '', updatedAt: '' };
}
const superAdmin = resolveStaffAccess({ isStaff: true, staffRole: 'admin' });

describe('platform staff capability resolution', () => {
  test('ordinary and legacy moderator/staff accounts do not inherit admin access', () => {
    for (const user of [{}, { isStaff: true, staffRole: 'moderator', badges: ['staff', 'moderator'] }, { badges: ['staff', 'active_developer'] }]) {
      expect(resolveStaffAccess(user).permissions).toEqual([]);
      expect(isLegacySuperAdmin(user)).toBe(false);
    }
  });
  test('existing explicit administrators and platform developers retain access', () => {
    for (const user of [{ isStaff: true, staffRole: 'admin' }, { badges: ['admin'] }, { badges: ['serikacord_developer'] }]) {
      expect(resolveStaffAccess(user).permissions).toEqual([...STAFF_PERMISSIONS]);
      expect(isLegacySuperAdmin(user)).toBe(true);
    }
  });
  test('combines independent role grants and does not imply publish or moderation access', () => {
    const access = resolveStaffAccess({}, [role('editor', ['changelog.manage']), role('reader', ['users.view', 'changelog.manage'])]);
    expect(access.permissions).toEqual(['users.view', 'changelog.manage']);
    expect(hasStaffPermission(access, 'changelog.publish')).toBe(false);
    expect(hasStaffPermission(access, 'users.moderate')).toBe(false);
  });
  test('unknown grants are ignored and banned accounts have no access', () => {
    expect(normalizeStaffPermissions(['*', 'admin', 'users.view', 'users.view'])).toEqual(['users.view']);
    expect(resolveStaffAccess({ isBanned: true, badges: ['admin'] }, [role('manager', ['staff.manage'])])).toEqual({ permissions: [], roles: [], isSuperAdmin: false });
  });
});

describe('legacy badge authority boundaries', () => {
  test('badge editors cannot grant platform developer/admin or alter legacy staff flags', () => {
    const editor = resolveStaffAccess({}, [role('editor', ['badges.manage'])]);
    for (const badge of ['admin', 'serikacord_developer', 'staff', 'moderator']) {
      expect(privilegedBadgeMutationError('editor', editor, { id: 'other' }, { badges: [badge] })).not.toBeNull();
    }
    expect(privilegedBadgeMutationError('editor', editor, {}, { isStaff: true, staffRole: 'admin' })).not.toBeNull();
    expect(privilegedBadgeMutationError('editor', editor, { badges: ['admin'] }, { badges: [] })).not.toBeNull();
    expect(privilegedBadgeMutationError('editor', editor, { badges: [] }, { badges: ['supporter'] })).toBeNull();
  });
  test('superadmins cannot remove their own last source of legacy access', () => {
    expect(privilegedBadgeMutationError('admin', superAdmin, { id: 'admin', badges: ['serikacord_developer'] }, { badges: [] })).not.toBeNull();
    expect(privilegedBadgeMutationError('admin', superAdmin, { id: 'admin', badges: ['admin'] }, { isStaff: true, staffRole: 'admin', badges: [] })).toBeNull();
    expect(privilegedBadgeMutationError('admin', superAdmin, { id: 'other', badges: ['admin'] }, { badges: [] })).toBeNull();
  });
});

describe('concurrent badge replacements', () => {
  test('a snapshot cannot restore revoked developer access', () => {
    const snapshot = { id: 'target', badges: ['serikacord_developer', 'supporter'], isStaff: false, staffRole: null };
    expect(sameStaffAuthoritySnapshot(snapshot, { ...snapshot })).toBe(true);
    expect(sameStaffAuthoritySnapshot(snapshot, { ...snapshot, badges: ['supporter'] })).toBe(false);
  });
  test('badge, staff flag and role changes each invalidate an in-flight replacement', () => {
    const snapshot = { badges: ['admin', 'staff'], isStaff: true, staffRole: 'admin' };
    expect(sameStaffAuthoritySnapshot(snapshot, { ...snapshot, isStaff: false })).toBe(false);
    expect(sameStaffAuthoritySnapshot(snapshot, { ...snapshot, staffRole: 'moderator' })).toBe(false);
    expect(sameStaffAuthoritySnapshot(snapshot, { ...snapshot, badges: ['admin', 'staff', 'supporter'] })).toBe(false);
    expect(sameStaffAuthoritySnapshot({ badges: null }, { badges: [] })).toBe(false);
  });
  test('freshly revoked acting badge permission cannot authorize a pending edit', () => {
    const before = resolveStaffAccess({}, [role('badges', ['badges.manage'])]);
    const after = resolveStaffAccess({}, []);
    expect(hasStaffPermission(before, 'badges.manage')).toBe(true);
    expect(hasStaffPermission(after, 'badges.manage')).toBe(false);
  });
});

describe('restoring suspended staff', () => {
  const moderator = resolveStaffAccess({}, [role('moderator', ['users.moderate'])]);
  test('delegated moderation can restore ordinary accounts but not staff', () => {
    expect(staffUnbanError(moderator, false)).toBeNull();
    expect(staffUnbanError(moderator, true)).not.toBeNull();
  });
  test('superadmins can restore staff accounts and ordinary users cannot unban', () => {
    expect(staffUnbanError(superAdmin, true)).toBeNull();
    expect(staffUnbanError(resolveStaffAccess({}), false)).not.toBeNull();
  });
  test('legacy fallback: flags, admin badges and any local role (even empty) count as staff', () => {
    expect(isLegacyStaffAccount({ isBanned: true })).toBe(false);
    expect(isLegacyStaffAccount({ isBanned: true, badges: ['admin'] })).toBe(true);
    expect(isLegacyStaffAccount({ isBanned: true, badges: ['serikacord_developer'] })).toBe(true);
    expect(isLegacyStaffAccount({ isStaff: true, staffRole: 'moderator' })).toBe(true);
    expect(isLegacyStaffAccount({}, [role('staff', ['changelog.publish'])])).toBe(true);
    expect(isLegacyStaffAccount({}, [role('empty-staff', [])])).toBe(true);
  });
});
