"use client";

import Link from "next/link";
import { ShieldAlert } from "lucide-react";
import { useGT } from "gt-next";
import { SUPPORT_EMAIL } from "@/lib/security/apiSuspension";

/** Shown in the Developer Portal while the owner's API access is suspended. */
export function ApiSuspendedNotice() {
  const gt = useGT();
  return (
    <div role="alert" className="mb-6 flex items-start gap-3 rounded-xl border border-red-500/30 bg-red-500/[0.08] px-4 py-3">
      <ShieldAlert className="mt-0.5 size-5 shrink-0 text-red-400" aria-hidden />
      <div className="min-w-0 text-sm text-[#d4d4d8]">
        <p className="font-semibold text-white">{gt("API access suspended")}</p>
        <p className="mt-1">
          {gt("Too many requests were sent after a 429 said to wait. No application of this owner can use the API or the gateway. SerikaCord accounts are not affected.")}
        </p>
        <p className="mt-1">
          {gt("Fix the cause, then contact {email} to get access back.", { email: SUPPORT_EMAIL })}{" "}
          <Link href="/developers/docs/topics/rate-limits#suspension" className="font-medium text-[#a78bfa] hover:underline">{gt("How it works")}</Link>
        </p>
      </div>
    </div>
  );
}
