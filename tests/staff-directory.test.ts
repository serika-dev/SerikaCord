import { describe, expect, test } from 'bun:test';
import {
  STAFF_DIRECTORY_DEFAULT_URL, STAFF_DIRECTORY_FRESH_MS, STAFF_DIRECTORY_STALE_MS,
  accountsIdToUserId, createStaffDirectory, hasDirectoryPermission, isStaffUserWith, resolveUserStaffAccess,
} from '../src/lib/staff/directory';
import { STAFF_PERMISSIONS, hasStaffPermission, staffUnbanError, type StaffRole } from '../src/lib/staff/permissions';

const ADMIN = '6620f0c2a1b2c3d4e5f60718';
const MOD = '6620f0c2a1b2c3d4e5f60719';
const adminUserId = accountsIdToUserId(ADMIN)!;
const modUserId = accountsIdToUserId(MOD)!;

function list(staff: { accountsId: string; roles: string[]; permissions: string[] }[]) {
  return {
    product: 'serikacord',
    roles: { admin: ['*'], moderator: ['users.view', 'users.moderate', 'logs.view'] },
    staff: staff.map((row) => ({ email: 'x@serika.moe', username: 'someone', ...row })),
    generatedAt: '2026-12-02T10:00:00.000Z',
  };
}
const DEFAULT_LIST = list([
  { accountsId: ADMIN, roles: ['admin'], permissions: ['*'] },
  { accountsId: MOD, roles: ['moderator'], permissions: ['logs.view', 'users.moderate', 'users.view', 'not.a.permission'] },
]);

function harness(options: { key?: string; body?: unknown } = {}) {
  let clock = 1_000_000;
  let respond: () => Response | Promise<Response> = () => Response.json(options.body ?? DEFAULT_LIST);
  const calls: { url: string; auth: string | null }[] = [];
  const warnings: string[] = [];
  const directory = createStaffDirectory({
    key: options.key ?? 'test-key',
    now: () => clock,
    warn: (message) => warnings.push(message),
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') });
      return respond();
    }) as typeof fetch,
  });
  return {
    directory, calls, warnings,
    advance: (ms: number) => { clock += ms; },
    fail: (status = 503) => { respond = () => new Response('nope', { status }); },
    down: () => { respond = () => { throw new Error('connect ECONNREFUSED'); }; },
    serve: (body: unknown) => { respond = () => Response.json(body); },
  };
}

const legacyRoles = (roles: StaffRole[] = []) => async () => roles;
const role = (name: string, permissions: StaffRole['permissions']): StaffRole => ({ id: name, name, description: '', permissions, createdAt: '', updatedAt: '' });

describe('Serika staff directory client', () => {
  test('matches users by the converted Serika Account id and sends the bearer key', async () => {
    const h = harness();
    expect(adminUserId).toBe('6620f0c2-a1b2-c3d4-e5f6-071800000000');
    expect(await h.directory.getStaffAccess(ADMIN)).toEqual({ roles: ['admin'], permissions: ['*'] });
    expect(await h.directory.getStaffAccess(modUserId.toUpperCase())).toEqual({ roles: ['moderator'], permissions: ['logs.view', 'users.moderate', 'users.view', 'not.a.permission'] });
    expect(await h.directory.getStaffAccess('6620f0c2a1b2c3d4e5f6071a')).toBeNull();
    expect(h.calls).toEqual([{ url: STAFF_DIRECTORY_DEFAULT_URL, auth: 'Bearer test-key' }]);
  });

  test('caches for 60 s, then refetches', async () => {
    const h = harness();
    await h.directory.getState();
    h.advance(STAFF_DIRECTORY_FRESH_MS - 1);
    await h.directory.getState();
    expect(h.calls.length).toBe(1);
    h.serve(list([{ accountsId: MOD, roles: ['moderator'], permissions: ['users.view'] }]));
    h.advance(2);
    expect(await h.directory.getStaffAccess(ADMIN)).toBeNull();
    expect(h.calls.length).toBe(2);
  });

  test('keeps the last good list for up to 24 h when refreshes fail, then nobody is staff', async () => {
    const h = harness();
    await h.directory.getState();
    h.fail();
    h.advance(STAFF_DIRECTORY_FRESH_MS + 1);
    expect(await h.directory.getStaffAccess(ADMIN)).toEqual({ roles: ['admin'], permissions: ['*'] });
    h.down();
    h.advance(STAFF_DIRECTORY_STALE_MS - STAFF_DIRECTORY_FRESH_MS - 10);
    expect((await h.directory.getState()).status).toBe('ready');
    h.advance(20);
    expect((await h.directory.getState()).status).toBe('expired');
    expect(await h.directory.getStaffAccess(ADMIN)).toBeNull();
    // An expired list never falls back to the local settings.
    expect((await resolveUserStaffAccess({ id: adminUserId, badges: ['admin'] }, legacyRoles(), h.directory)).permissions).toEqual([]);
  });

  test('falls back only when no list has ever loaded, and warns once', async () => {
    const h = harness();
    h.down();
    expect(await h.directory.getStaffAccess(ADMIN)).toBeUndefined();
    expect(await h.directory.getStaffAccess(ADMIN)).toBeUndefined();
    expect(h.warnings.length).toBe(1);
    const legacy = await resolveUserStaffAccess({ id: 'local', isStaff: true, staffRole: 'admin' }, legacyRoles(), h.directory);
    expect(legacy).toMatchObject({ isSuperAdmin: true, source: 'legacy' });
    // Retries after the back-off, and once loaded the list is the only source.
    h.serve(DEFAULT_LIST);
    h.advance(20_000);
    const directoryAccess = await resolveUserStaffAccess({ id: 'local', isStaff: true, staffRole: 'admin' }, legacyRoles(), h.directory);
    expect(directoryAccess).toMatchObject({ isSuperAdmin: false, permissions: [], source: 'directory' });
  });

  test('a missing key or a rejected key never locks everyone out', async () => {
    const noKey = harness({ key: '' });
    expect(await noKey.directory.getStaffAccess(ADMIN)).toBeUndefined();
    expect(noKey.calls.length).toBe(0);
    const badKey = harness();
    badKey.fail(401);
    expect((await badKey.directory.getState()).status).toBe('unavailable');
    expect(badKey.warnings.join(' ')).not.toContain('test-key');
  });

  test('a malformed response is a failed load', async () => {
    const h = harness({ body: { product: 'serikadev', staff: [] } });
    expect((await h.directory.getState()).status).toBe('unavailable');
  });

  test("'*' grants every permission", () => {
    expect(hasDirectoryPermission({ permissions: ['*'] }, 'anything')).toBe(true);
    expect(hasDirectoryPermission({ permissions: ['users.view'] }, 'users.view')).toBe(true);
    expect(hasDirectoryPermission({ permissions: ['users.view'] }, 'users.moderate')).toBe(false);
    expect(hasDirectoryPermission(null, 'users.view')).toBe(false);
  });
});

describe('staff checks backed by the directory', () => {
  test("'*' is super-admin; other staff get exactly their listed permissions", async () => {
    const h = harness();
    const admin = await resolveUserStaffAccess({ id: adminUserId }, legacyRoles(), h.directory);
    expect(admin.isSuperAdmin).toBe(true);
    expect(admin.permissions).toEqual([...STAFF_PERMISSIONS]);
    expect(admin.roles.map((r) => r.name)).toEqual(['admin']);
    const mod = await resolveUserStaffAccess({ id: modUserId }, legacyRoles(), h.directory);
    expect(mod.isSuperAdmin).toBe(false);
    expect(mod.permissions).toEqual(['users.view', 'users.moderate', 'logs.view']);
    expect(hasStaffPermission(mod, 'users.moderate')).toBe(true);
    expect(hasStaffPermission(mod, 'badges.manage')).toBe(false);
  });

  test('local flags, staff badges and local roles no longer grant anything once the list loads', async () => {
    const h = harness();
    const user = { id: '0b5d4a52-0000-4000-8000-000000000001', isStaff: true, staffRole: 'admin', badges: ['admin', 'serikacord_developer', 'staff'] };
    let legacyRead = false;
    const access = await resolveUserStaffAccess(user, async () => { legacyRead = true; return [role('mod', ['users.view'])]; }, h.directory);
    expect(access).toMatchObject({ permissions: [], isSuperAdmin: false, roles: [] });
    expect(legacyRead).toBe(false);
    expect(await isStaffUserWith(user, legacyRoles([role('mod', ['users.view'])]), h.directory)).toBe(false);
  });

  test('banned staff have no access but stay protected staff accounts', async () => {
    const h = harness();
    const bannedMod = { id: modUserId, isBanned: true };
    expect((await resolveUserStaffAccess(bannedMod, legacyRoles(), h.directory)).permissions).toEqual([]);
    expect(await isStaffUserWith(bannedMod, legacyRoles(), h.directory)).toBe(true);
    const moderator = await resolveUserStaffAccess({ id: modUserId }, legacyRoles(), h.directory);
    const admin = await resolveUserStaffAccess({ id: adminUserId }, legacyRoles(), h.directory);
    expect(staffUnbanError(moderator, await isStaffUserWith(bannedMod, legacyRoles(), h.directory))).not.toBeNull();
    expect(staffUnbanError(admin, true)).toBeNull();
  });
});
