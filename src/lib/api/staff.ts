import { Elysia } from 'elysia';
import { getStaffAuth, isMissingStaffTable } from '../services/staffAuth';
import { STAFF_MANAGED_ELSEWHERE_MESSAGE, STAFF_MANAGEMENT_URL } from '../staff/directory';

/**
 * Staff are managed on serika.moe (https://serika.moe/admin/staff) for every
 * Serika product. SerikaCord only reads its staff from there, so the old role
 * and member editors answer 403 and point at serika.moe.
 */
function managedOnSerikaMoe({ set }: { set: { status?: number | string } }) {
  set.status = 403;
  return { error: STAFF_MANAGED_ELSEWHERE_MESSAGE, manageUrl: STAFF_MANAGEMENT_URL };
}

export const staffRoutes = new Elysia({ prefix: '/admin' })
  .onError(({ error, set }) => {
    if (isMissingStaffTable(error)) {
      set.status = 503;
      return { error: 'Staff role management is not available yet. Apply the staff roles migration to finish setup.' };
    }
  })
  .onBeforeHandle(({ set }) => { set.headers['Cache-Control'] = 'private, no-store'; })
  .get('/access', async ({ headers, cookie, set }) => {
    const auth = await getStaffAuth(headers, cookie);
    if (!auth.user || !auth.access) {
      set.status = auth.status;
      return { error: auth.error || 'Unauthorized' };
    }
    return { ...auth.access, manageUrl: STAFF_MANAGEMENT_URL };
  })
  .get('/staff/roles', managedOnSerikaMoe)
  .post('/staff/roles', managedOnSerikaMoe)
  .patch('/staff/roles/:roleId', managedOnSerikaMoe)
  .delete('/staff/roles/:roleId', managedOnSerikaMoe)
  .get('/staff/members', managedOnSerikaMoe)
  .put('/staff/members/:userId', managedOnSerikaMoe);
