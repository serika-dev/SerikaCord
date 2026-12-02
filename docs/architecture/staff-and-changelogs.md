# Staff access and changelog publishing

## Staff access

Staff are managed on serika.moe for every Serika product (Admin → Staff at
https://serika.moe/admin/staff). SerikaCord reads its staff from the Serika
staff directory, product key `serikacord`, in `src/lib/staff/directory.ts`:

- `GET https://serika.moe/api/internal/staff/serikacord` with
  `Authorization: Bearer $SERIKA_STAFF_KEY` (`SERIKA_STAFF_URL` overrides the
  URL). The response lists each person's Serika Account id (`accountsId`, a
  Mongo ObjectId hex string) with their roles and expanded permissions. The id
  is converted the same way sign-in does (`mongoIdToUUID`: right-padded with
  zeros into a UUID) to match `users.id`.
- `*` means super-administrator (every permission). Anyone else gets exactly
  the listed permissions that exist in `STAFF_PERMISSIONS`; anyone not in the
  list is not staff. Banned accounts get no access, but still count as staff
  for ban and strike protection.
- The list is cached for 60 s; when a refresh fails, the last good list is used
  for up to 24 h, after which nobody is staff until it loads again.
- Fallback: only while no list has ever loaded in the process (serika.moe
  unreachable since start, or `SERIKA_STAFF_KEY` unset) does SerikaCord use the
  old local sources: `users.is_staff` + `staff_role = 'admin'`, the `admin` /
  `serikacord_developer` badges, and `staff_role_assignments`. A warning is
  logged once. Once a list has loaded, it is the only source.

Local staff management is read-only: User Settings → Staff Roles shows your own
roles and permissions with a link to serika.moe, and every `/api/admin/staff/*`
endpoint answers 403 `Staff are managed on serika.moe` (with `manageUrl`).
`GET /api/admin/access` returns your access and its `source` (`directory` or
`legacy`). The default roles on serika.moe are admin (`*`), moderator, support,
developer and community; extra permissions use the names below.

User lookup (`users.view`) is separate from moderation (`users.moderate`) and
badge management (`badges.manage`); give staff both lookup and the actions they
need. Server lookup (`servers.view`) is similarly separate from destructive
server management (`servers.manage`). Banner announcements require
`settings.manage`; sending their content as system DMs requires
`broadcast.send`. The announcements screen performs only the operations the
actor is allowed to perform.

Message reports (Trust & Safety → Reports) need `reports.review`: it shows
reported messages (including the disclosed plaintext of reported end-to-end
encrypted messages, never the rest of the conversation) and allows dismiss,
resolve, reopen, staff notes and deleting the reported message. Strikes, chat
restrictions and suspensions from a report also need `safety.review`. Staff
with only `reports.review` see the Reports tab alone. The serika.moe moderator
role includes both.

Apps & Bots (bot verification queue, App Directory staff picks and
delisting) needs `apps.manage` (the serika.moe developer role has it). Approving verification sets `applications.verified` and
recalculates the owner's Verified Bot Developer badge; rejecting, revoking and
delisting require a reason the developer sees in the developer portal. Actions
are logged as `update_settings` with `targetId` `application:<id>` and an
`op` (`app_verification_approve`, `app_delist`, ...).

Only super-administrators may change privileged badges (`staff`, `admin`,
`moderator`, `serikacord_developer`) or the legacy `is_staff` / `staff_role`
columns; those only matter for the fallback above. Every admin route checks
fresh access through `getStaffAuth`; no JWT or client permission list is
authoritative. Unbans and badge changes serialize with a transaction-scoped
advisory lock, recheck access inside the transaction, and write audit records.

Apply `drizzle/manual_changelog_announcements.sql` manually before using the
changelog tools; it only creates tables/indexes if missing.
`drizzle/manual_staff_roles.sql` is only needed for the legacy fallback.

## Changelogs

In User Settings → Changelog Popups, create a draft with a title, optional
version, and Markdown body. Preview uses the same dialog readers see. Save
the draft, then publish it when ready. Published content is immutable until
withdrawn; updating it requires another publish action.

- `changelog.manage` permits drafting and editing.
- `changelog.publish` permits publication/withdrawal. It can review existing
  drafts without editing them.
- Either capability permits reading the admin changelog list.

The channel/DM app shell loads `/api/changelogs` through `sharedGet` and
BootPrefetch. Only the latest published entry opens automatically; the
latest 50 published entries remain available through What's new in settings.
Visible clients recheck on focus and every five minutes. New publication does
not send chat messages or DMs.

Closing the dialog records read receipts for entries viewed during that
session. Receipts are stored per account and entry, survive withdrawal and
republishing, and are shared across devices. Local storage retries failed
receipts and synchronizes dismissal across tabs. Publish a new entry when a
new popup is intended. A new account sees the latest release, without a queue
of older popups.

The feed excludes drafts/future publications and internal author identifiers.
Draft updates include an atomic unpublished predicate, so an edit cannot
modify already-published content during a concurrent publish request.
Read acknowledgments are idempotent and do not expose whether draft IDs exist.

## Verification

Pure tests in `tests/staff-directory.test.ts` (directory client: cache, stale
list, never-loaded fallback, `*`), `tests/staff-permissions.test.ts` and
`tests/changelog-announcements.test.ts` cover staff access, privileged badges,
publication filtering, and read/history behavior. Use an
isolated test account and test server for live verification after applying
the migrations; never exercise publication against real users as a test.
