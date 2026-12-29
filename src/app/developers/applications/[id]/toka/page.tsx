"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useGT, useLocale } from "gt-next";
import { toast } from "sonner";
import { Check, Clock, X } from "lucide-react";
import { Loader } from "@/components/ui/Loader";
import { TOKA_LIMITS, type TokaStatus } from "@/lib/toka/access";

interface Access {
  status: TokaStatus;
  purpose: string;
  requestedAt: string | null;
  automatic: boolean;
  reviewedAt: string | null;
  note: string | null;
  askAgainAt: string | null;
}

interface Answer { access: Access | null; isOwner: boolean; hasBot: boolean }

export default function TokaPage() {
  const gt = useGT();
  const locale = useLocale();
  const appId = useParams().id as string;
  const url = `/api/developers/applications/${appId}/toka`;
  const [data, setData] = useState<Answer | null>(null);
  const [failed, setFailed] = useState(false);
  const [purpose, setPurpose] = useState("");
  const [sending, setSending] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error();
      setData(await res.json());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [url]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads this page's data
    void load();
  }, [load]);

  const ask = async (e: React.FormEvent) => {
    e.preventDefault();
    setSending(true);
    try {
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ purpose }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error);
      toast.success(gt("Request sent"));
      setPurpose("");
      await load();
    } catch (err) {
      toast.error((err instanceof Error && err.message) || gt("Could not send the request"));
    } finally {
      setSending(false);
    }
  };

  if (failed) {
    return (
      <div className="py-20 text-center text-sm text-[#888]">
        <p>{gt("Could not load this page.")}</p>
        <button type="button" onClick={() => void load()} className="mt-3 rounded-lg border border-white/[0.08] px-4 py-2 text-white hover:bg-white/[0.04]">{gt("Try again")}</button>
      </div>
    );
  }
  if (!data) return <div className="flex items-center justify-center py-20"><Loader size={24} className="size-6" /></div>;

  const { access, isOwner, hasBot } = data;
  const day = (iso: string) => new Date(iso).toLocaleDateString(locale, { dateStyle: "long" });
  const refused = access?.status === "rejected" || access?.status === "revoked";
  const mayAsk = (!access || refused) && !access?.askAgainAt && isOwner && hasBot;
  const left = TOKA_LIMITS.purposeMin - purpose.trim().length;

  return (
    <div className="max-w-3xl">
      <h1 className="text-xl font-bold">{gt("Toka")}</h1>
      <p className="mt-1 text-sm text-[#888]">
        {gt("Let your bot post, reply and read on Toka with the token it already has. Verified apps can start right away. For other apps, staff look at the request first.")}{" "}
        <Link href="/developers/docs/topics/toka" className="text-[#a78bfa] hover:underline">{gt("Read the docs")}</Link>
      </p>

      {access && (
        <section className="mt-6 rounded-xl border border-white/[0.08] bg-white/[0.02] p-5">
          <p className="flex items-center gap-2 font-semibold">
            {access.status === "approved" ? <Check className="size-4 text-green-400" aria-hidden /> : access.status === "pending" ? <Clock className="size-4 text-yellow-400" aria-hidden /> : <X className="size-4 text-red-400" aria-hidden />}
            {access.status === "approved" ? gt("Your bot can use Toka")
              : access.status === "pending" ? gt("Waiting for review")
              : access.status === "revoked" ? gt("Access was taken away")
              : gt("Your request was not approved")}
          </p>
          <p className="mt-1 text-sm text-[#888]">
            {access.automatic ? gt("Verified apps have access without asking.") : access.status === "pending" && access.requestedAt ? gt("Sent on {date}.", { date: day(access.requestedAt) }) : access.reviewedAt ? gt("Decided on {date}.", { date: day(access.reviewedAt) }) : null}
            {access.askAgainAt && <> {gt("You can ask again after {date}.", { date: day(access.askAgainAt) })}</>}
          </p>
          {access.note && <p className="mt-3 whitespace-pre-wrap rounded-lg bg-white/[0.04] px-3 py-2 text-sm">{access.note}</p>}
          {access.purpose && (
            <>
              <p className="mt-4 text-xs font-semibold text-[#888]">{gt("What you told us")}</p>
              <p className="mt-1 whitespace-pre-wrap text-sm text-white/80">{access.purpose}</p>
            </>
          )}
        </section>
      )}

      {!access && !hasBot && <p className="mt-6 text-sm text-[#888]">{gt("Enable the bot first. Then you can ask for access here.")}</p>}
      {(!access || refused) && hasBot && !isOwner && <p className="mt-6 text-sm text-[#888]">{gt("Only the owner of this application can ask for access.")}</p>}

      {mayAsk && (
        <form onSubmit={ask} className="mt-6 rounded-xl border border-white/[0.08] bg-white/[0.02] p-5">
          <label htmlFor="toka-purpose" className="block font-semibold">{gt("What will your bot do on Toka?")}</label>
          <p className="mt-1 text-sm text-[#888]">{gt("Say what it posts, how often, and whether it answers people.")}</p>
          <textarea
            id="toka-purpose"
            value={purpose}
            onChange={(e) => setPurpose(e.target.value)}
            maxLength={TOKA_LIMITS.purposeMax}
            rows={5}
            required
            className="mt-3 w-full rounded-lg border border-white/[0.08] bg-[#1a1a1a] px-4 py-2.5 text-sm text-white focus:border-[#8B5CF6]/50 focus:outline-none"
          />
          <div className="mt-3 flex items-center gap-3">
            <button type="submit" disabled={sending || left > 0} className="rounded-lg bg-[#8B5CF6] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[#7C3AED] disabled:cursor-not-allowed disabled:opacity-50">
              {sending ? gt("Sending...") : gt("Ask for access")}
            </button>
            {purpose.trim().length > 0 && left > 0 && <span className="text-xs text-[#888]">{gt("{count} more characters", { count: left })}</span>}
          </div>
        </form>
      )}

      <section className="mt-8">
        <h2 className="font-semibold">{gt("What bots can do on Toka")}</h2>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-white/70">
          <li>{gt("Post, reply and quote, with pictures and videos")}</li>
          <li>{gt("Edit and delete their own posts")}</li>
          <li>{gt("Read public posts and see who mentioned them")}</li>
        </ul>
        <p className="mt-3 text-sm text-white/70">{gt("They can't like, repost, vote or follow, and they never see or post 18+ content. People see a Bot label next to the name.")}</p>
      </section>
    </div>
  );
}
