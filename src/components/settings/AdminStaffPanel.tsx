"use client";

import { ExternalLink } from "lucide-react";
import { useGT } from "gt-next";
import type { StaffAccess } from "@/hooks/useStaffAccess";
import { useStaffPermissionGroups } from "./staffPermissionLabels";

// Staff are managed on serika.moe for every Serika product; this view only shows your own access.
const STAFF_MANAGEMENT_URL = "https://serika.moe/admin/staff";

export default function AdminStaffPanel({ access }: { access: StaffAccess }) {
  const gt = useGT();
  const groups = useStaffPermissionGroups();
  const granted = new Set(access.permissions);
  const visibleGroups = groups
    .map((group) => ({ ...group, permissions: group.permissions.filter((permission) => granted.has(permission.id)) }))
    .filter((group) => group.permissions.length > 0);

  return <section className="space-y-6 text-[var(--app-text)]">
    <div>
      <h2 className="text-xl font-bold leading-tight text-[var(--text-primary)] max-md:hidden">{gt("Staff roles & permissions")}</h2>
      <p className="mt-2 max-w-2xl text-sm font-semibold">{gt("Staff are managed on serika.moe")}</p>
      <p className="mt-1 max-w-2xl text-sm leading-relaxed text-[var(--app-muted)]">{gt("Roles and permissions come from the Serika staff directory. Changes made there reach SerikaCord within a minute.")}</p>
      <a
        href={STAFF_MANAGEMENT_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="mt-3 inline-flex min-h-10 items-center gap-2 rounded-lg border border-[var(--app-border)] px-3 py-2 text-sm font-medium hover:bg-[var(--bg-hover)]"
      >
        <ExternalLink className="size-4" aria-hidden="true" />
        <span dir="ltr">serika.moe/admin/staff</span>
      </a>
    </div>

    {access.source === "legacy" && <p role="status" className="max-w-2xl border-s-2 border-[var(--app-border)] ps-3 text-sm text-[var(--app-muted)]">{gt("The staff directory can't be reached right now, so SerikaCord is using its previous staff settings.")}</p>}

    <div className="space-y-2">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--app-muted)]">{gt("Roles")}</h3>
      {access.roles.length > 0
        ? <ul className="space-y-1 text-sm">{access.roles.map((role) => <li key={role.id} className="font-medium">{role.name}</li>)}</ul>
        : access.isSuperAdmin && <p className="text-sm font-medium">{gt("Administrator")}</p>}
    </div>

    <div className="space-y-3">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--app-muted)]">{gt("Effective access")}</h3>
      {access.isSuperAdmin && <p className="text-sm">{gt("Full access to every staff tool.")}</p>}
      {!access.isSuperAdmin && !visibleGroups.length && <p className="text-sm text-[var(--app-muted)]">{gt("No delegated permissions")}</p>}
      {!access.isSuperAdmin && visibleGroups.map((group) => <div key={group.name}>
        <h4 className="mb-2 text-sm font-semibold">{group.name}</h4>
        <ul className="divide-y divide-[var(--app-border)] rounded-lg border border-[var(--app-border)]">
          {group.permissions.map((permission) => <li key={permission.id} className="p-3">
            <span className="block text-sm font-medium">{permission.name}</span>
            <span className="mt-0.5 block text-xs leading-relaxed text-[var(--app-muted)]">{permission.description}</span>
          </li>)}
        </ul>
      </div>)}
    </div>
  </section>;
}
