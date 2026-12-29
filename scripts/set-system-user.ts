/**
 * Make one person's account a system account (or take it back with --off): the
 * SYSTEM label, always reachable by DM, no friend requests, no calls. It gives
 * no staff rights. The account is named by its Serika Accounts id.
 *
 * Reports by default. Writes ONLY with --apply.
 *   bun scripts/set-system-user.ts <accounts id> [--off] [--apply]
 */
import { Client } from 'pg';
import { accountsIdToUserId } from '../src/lib/staff/directory';

const id = accountsIdToUserId(process.argv[2] ?? '');
const on = !process.argv.includes('--off');

async function main() {
  if (!id) throw new Error('usage: set-system-user.ts <24-character Serika Accounts id> [--off] [--apply]');
  const url = process.env.POSTGRES_URI;
  if (!url) throw new Error('POSTGRES_URI is not set');
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    const { rows } = await db.query('SELECT username, is_system, is_bot FROM users WHERE id = $1', [id]);
    if (rows.length !== 1) throw new Error('no SerikaCord account for that id (it is made on the first sign-in)');
    console.log(`[system-user] @${rows[0].username}: system ${Boolean(rows[0].is_system)} -> ${on}`);
    if (!process.argv.includes('--apply')) return console.log('[system-user] nothing written; add --apply');
    await db.query('UPDATE users SET is_system = $2 WHERE id = $1', [id, on]);
    console.log('[system-user] done');
  } finally {
    await db.end();
  }
}

main().catch((e) => {
  console.error('[system-user] failed:', e.message);
  process.exit(1);
});
