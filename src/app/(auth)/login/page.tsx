"use client";

import { useState, useEffect, Suspense } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Eye, EyeOff, KeyRound } from "lucide-react";
import { T, useGT } from "gt-next";
import { useAuth } from "@/contexts/AuthContext";
import { Loader } from "@/components/ui/Loader";
import { QRLoginPanel } from "@/components/auth/QRLoginPanel";
import { safeRedirect } from "@/lib/safeRedirect";
import { clearMessageCache } from "@/lib/chat/messageCache";
import {
  handoffReasonForLoginCode,
  parseHandoffError,
  passkeyStartHref,
  type HandoffErrorCode,
  type LoginHandoffReason,
} from "@/lib/accountsHandoff";

type GTFunc = ReturnType<typeof useGT>;

/** Message for a `/login?error=` code set by the passkey sign-in callback. */
function handoffErrorMessage(code: HandoffErrorCode, gt: GTFunc): string {
  switch (code) {
    case "passkey_expired":
      return gt("Your passkey sign-in expired or was already used. Please try again.");
    case "passkey_cancelled":
      return gt("Passkey sign-in was cancelled.");
    case "passkey_unavailable":
      return gt("Serika Accounts is unavailable right now. Please try again in a moment.");
    case "passkey_age":
      return gt("This account is suspended until the age requirement is met.");
    case "passkey_rate_limited":
      return gt("Too many sign-in attempts. Please wait a few minutes and try again.");
    default:
      return gt("Passkey sign-in failed. Please try again.");
  }
}

/** Message for a password login that needs the Serika Accounts sign-in. */
function loginHandoffMessage(reason: LoginHandoffReason, gt: GTFunc): string {
  return reason === "passkey"
    ? gt("This account requires a passkey to sign in.")
    : gt("This account uses two-factor authentication. Continue on Serika Accounts to sign in.");
}

/**
 * "Sign in with passkey": a plain same-origin link (full-page navigation, no
 * popup) so it also works in the desktop and mobile app shells. The server
 * sends the browser on to Serika Accounts and back.
 */
function PasskeyButton({
  href,
  pending,
  onStart,
  prominent = false,
  label,
}: {
  href: string;
  pending: boolean;
  onStart: () => void;
  prominent?: boolean;
  label: string;
}) {
  const gt = useGT();
  return (
    <a
      href={href}
      onClick={(e) => {
        // A plain click navigates this tab; modified clicks open another one.
        if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) onStart();
      }}
      aria-busy={pending || undefined}
      className={
        prominent
          ? "flex w-full h-11 items-center justify-center gap-2 rounded-xl bg-[var(--app-accent)] px-4 text-sm font-semibold text-[var(--text-on-accent)] transition-all hover:brightness-110 active:scale-[0.99] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--app-accent)]"
          : "flex w-full h-11 items-center justify-center gap-2 rounded-xl border border-white/[0.12] bg-white/[0.04] px-4 text-sm font-semibold text-white transition-colors hover:bg-white/[0.08] active:scale-[0.99] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--app-accent)]"
      }
    >
      {pending ? <Loader size={16} /> : <KeyRound className="h-4 w-4 shrink-0" aria-hidden />}
      <span className="truncate">{pending ? gt("Redirecting to Serika Accounts…") : label}</span>
    </a>
  );
}

function LoginForm() {
  const gt = useGT();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user, isLoading: authLoading, login } = useAuth();
  // Only same-site paths: a raw ?redirect= reaches router.replace(), which
  // would follow javascript: or off-site URLs.
  const redirectTo = safeRedirect(searchParams.get("redirect"));
  // Set by the passkey sign-in callback (/api/auth/accounts/callback).
  const handoffError = parseHandoffError(searchParams.get("error"));
  const signedIn = searchParams.get("signed_in") === "1";
  const passkeyHref = passkeyStartHref(redirectTo);
  const [passkeyPending, setPasskeyPending] = useState(false);
  // A password login that Serika Accounts refused with PASSKEY_REQUIRED /
  // TWO_FACTOR_REQUIRED: offer its sign-in instead of a generic error.
  const [loginHandoff, setLoginHandoff] = useState<LoginHandoffReason | null>(null);
  // QR login is the default on desktop (scan with your phone). On mobile there's
  // no second device to scan with, so we go straight to the password form and
  // don't offer QR at all.
  const [isDesktop, setIsDesktop] = useState(false);
  const [usePassword, setUsePassword] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const update = () => setIsDesktop(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  // On mobile, force the password form; QR is desktop-only.
  const showQr = isDesktop && !usePassword;
  const [isLoading, setIsLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [formData, setFormData] = useState({
    email: "",
    password: "",
  });

  // Coming back from a passkey sign-in: drop the previous account's cached
  // messages, like a password login does.
  useEffect(() => {
    if (signedIn) clearMessageCache();
  }, [signedIn]);

  // Back button from Serika Accounts restores this page from the bfcache with
  // the "Redirecting…" state still set.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setPasskeyPending(false);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  // Redirect if already authenticated (via AuthContext). After a passkey
  // sign-in, continue even without a user: a suspended account then lands on
  // Account Standing, exactly like after a password login.
  useEffect(() => {
    if (!authLoading && (user || signedIn)) {
      router.replace(redirectTo);
    }
  }, [user, authLoading, router, redirectTo, signedIn]);

  const startPasskey = () => setPasskeyPending(true);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setError("");
    setLoginHandoff(null);

    try {
      // Use AuthContext.login() which calls refresh() internally,
      // ensuring the user state is updated before we navigate.
      await login(formData.email, formData.password);
      router.replace(redirectTo);
    } catch (err) {
      const reason = handoffReasonForLoginCode((err as { code?: unknown } | null)?.code);
      if (reason) {
        setLoginHandoff(reason);
      } else {
        setError(err instanceof Error ? err.message : gt("Something went wrong"));
      }
      setIsLoading(false);
    }
  };

  if (signedIn) {
    return (
      <div className="flex flex-col items-center gap-4 py-16 text-center" role="status">
        <Loader size={28} />
        <p className="text-sm text-white/70">
          <T>Signing you in…</T>
        </p>
      </div>
    );
  }

  return (
    <div>
      {/* Header */}
      <div className="text-center mb-8">
        <h1 className="text-[1.6rem] font-bold tracking-[-0.02em] text-white mb-1">
          <T>Welcome back</T>
        </h1>
        <p className="text-[#a1a1aa] text-sm">
          <T>Sign in to your Serika account</T>
        </p>
      </div>

      {handoffError && (
        <div
          role="alert"
          className="mb-5 p-3 rounded-md bg-red-500/10 border border-red-500/20 text-red-400 text-sm"
        >
          {handoffErrorMessage(handoffError, gt)}
        </div>
      )}

      {!showQr ? (
        /* ── Password / email login ─────────────────────────────────── */
        <form onSubmit={handleSubmit} className="space-y-5">
          {error && (
            <div className="p-3 rounded-md bg-red-500/10 border border-red-500/20 text-red-400 text-sm">
              {error}
            </div>
          )}

          {/* Email Field */}
          <div className="space-y-2">
            <Label className="text-sm font-medium text-[#888888]">
              {gt("Email")}
            </Label>
            <Input
              type="email"
              required
              value={formData.email}
              onChange={(e) => setFormData({ ...formData, email: e.target.value })}
              className="h-11 bg-[#111111] border-white/[0.08] text-white placeholder:text-[#555555] rounded-xl focus:border-[#8B5CF6]/60 focus:ring-1 focus:ring-[#8B5CF6]/40 focus-visible:ring-[#8B5CF6]/40 transition-colors"
              placeholder="you@example.com"
            />
          </div>

          {/* Password Field */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label className="text-sm font-medium text-[#888888]">
                {gt("Password")}
              </Label>
              {/* Passwords are owned by Serika Accounts, which serves the reset flow. */}
              <a
                href="https://accounts.serika.dev/forgot-password"
                className="text-xs text-[#8B5CF6] hover:text-[#A78BFA] transition-colors"
              >
                <T>Forgot password?</T>
              </a>
            </div>
            <div className="relative">
              <Input
                type={showPassword ? "text" : "password"}
                required
                value={formData.password}
                onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                className="h-11 bg-[#111111] border-white/[0.08] text-white placeholder:text-[#555555] rounded-xl focus:border-[#8B5CF6]/60 focus:ring-1 focus:ring-[#8B5CF6]/40 focus-visible:ring-[#8B5CF6]/40 transition-colors pr-11"
                placeholder={gt("Enter your password")}
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-[#555555] hover:text-white transition-colors"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {/* Accounts that need a passkey / 2FA: sign in on Serika Accounts */}
          {loginHandoff && (
            <div
              role="alert"
              className="space-y-3 rounded-xl border border-[var(--app-accent)]/40 bg-[var(--app-accent)]/10 p-4"
            >
              <p className="text-sm text-white">{loginHandoffMessage(loginHandoff, gt)}</p>
              <PasskeyButton
                href={loginHandoff === "passkey" ? passkeyHref : passkeyStartHref(redirectTo, { passkey: false })}
                pending={passkeyPending}
                onStart={startPasskey}
                prominent
                label={loginHandoff === "passkey" ? gt("Sign in with passkey") : gt("Continue on Serika Accounts")}
              />
            </div>
          )}

          {/* Submit Button */}
          <Button
            type="submit"
            disabled={isLoading}
            className="w-full h-11 bg-[#8B5CF6] hover:bg-[#7C3AED] text-white font-semibold rounded-xl transition-all hover:scale-[1.01] active:scale-[0.99] disabled:opacity-50 shadow-[0_0_20px_rgba(139,92,246,0.25)]"
          >
            {isLoading ? <Loader size={16} /> : gt("Sign in")}
          </Button>

          {!loginHandoff && (
            <>
              <div className="flex items-center gap-3 text-xs uppercase tracking-wide text-white/40" aria-hidden>
                <span className="h-px flex-1 bg-white/[0.08]" />
                <T>or</T>
                <span className="h-px flex-1 bg-white/[0.08]" />
              </div>
              <PasskeyButton href={passkeyHref} pending={passkeyPending} onStart={startPasskey} label={gt("Sign in with passkey")} />
              <ProviderButtons redirectTo={redirectTo} />
            </>
          )}

          {/* Switch back to QR login (desktop only) */}
          {isDesktop && (
            <button
              type="button"
              onClick={() => {
                setError("");
                setLoginHandoff(null);
                setUsePassword(false);
              }}
              className="block w-full text-sm text-center text-[#888888] hover:text-white transition-colors pt-1"
            >
              <T>Log in with a QR code instead</T>
            </button>
          )}

          {/* Register Link */}
          <p className="text-sm text-center text-[#888888] pt-3 border-t border-white/[0.06]">
            <T>Don&apos;t have an account?</T>{" "}
            <Link
              href={`/register${redirectTo !== "/channels/me" ? `?redirect=${encodeURIComponent(redirectTo)}` : ""}`}
              className="text-[#8B5CF6] hover:text-[#A78BFA] transition-colors font-medium"
            >
              <T>Sign up</T>
            </Link>
          </p>
        </form>
      ) : (
        /* ── QR login (default) ─────────────────────────────────────── */
        <div className="space-y-6">
          <QRLoginPanel
            redirectTo={redirectTo}
            onApproved={(to) => router.replace(safeRedirect(to))}
          />

          <PasskeyButton href={passkeyHref} pending={passkeyPending} onStart={startPasskey} label={gt("Sign in with passkey")} />
          <ProviderButtons redirectTo={redirectTo} />

          {/* Switch to password/email login */}
          <button
            type="button"
            onClick={() => setUsePassword(true)}
            className="block w-full text-sm text-center text-[#888888] hover:text-white transition-colors"
          >
            <T>Want to log in with password/email instead?</T>
          </button>

          {/* Register Link */}
          <p className="text-sm text-center text-[#888888] pt-3 border-t border-white/[0.06]">
            <T>Don&apos;t have an account?</T>{" "}
            <Link
              href={`/register${redirectTo !== "/channels/me" ? `?redirect=${encodeURIComponent(redirectTo)}` : ""}`}
              className="text-[#8B5CF6] hover:text-[#A78BFA] transition-colors font-medium"
            >
              <T>Sign up</T>
            </Link>
          </p>
        </div>
      )}
    </div>
  );
}


type SignInProvider = "discord" | "github" | "anilist" | "myanimelist";

function ProviderMark({ provider, className = 'h-5 w-5' }: { provider: SignInProvider; className?: string }) {
    switch (provider) {
        case 'discord':
            return (
                <svg className={`${className} text-[#5865F2]`} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z" />
                </svg>
            );
        case 'github':
            return (
                <svg className={`${className} text-white`} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M12 .5C5.65.5.5 5.65.5 12a11.5 11.5 0 0 0 7.86 10.92c.58.1.79-.25.79-.56v-2c-3.2.7-3.88-1.37-3.88-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.41-2.69 5.38-5.25 5.67.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
                </svg>
            );
        case 'anilist':
            return (
                <svg className={className} viewBox="0 0 512 512" fill="none" aria-hidden="true">
                    <rect width="512" height="512" rx="107" fill="#152232" />
                    <g transform="translate(26 40) scale(0.9)">
                        <path d="M329 337V146c0-17-9-26-26-26h-36c-17 0-26 9-26 26v191h88z" fill="#02A9FF" />
                        <path d="M329 337v56h94c17 0 26-9 26-26v-30H329z" fill="#02A9FF" />
                        <path fillRule="evenodd" clipRule="evenodd" d="M174 120 73 393h75l17-52h91l17 52h75L247 120h-73zm10 164 27-84 27 84h-54z" fill="#fff" />
                    </g>
                </svg>
            );
        case 'myanimelist':
            return (
                <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
                    <rect width="24" height="24" rx="5" fill="#2E51A2" />
                    <text x="12" y="15.6" textAnchor="middle" fontSize="8.2" fontWeight="800" fill="#fff" fontFamily="Arial, Helvetica, sans-serif">MAL</text>
                </svg>
            );
    }
}


/** Straight to that sign-in on Serika Accounts (AniList / MyAnimeList once linked there). */
function ProviderButtons({ redirectTo }: { redirectTo: string }) {
  const providers: [SignInProvider, string][] = [
    ["discord", "Discord"],
    ["github", "GitHub"],
    ["anilist", "AniList"],
    ["myanimelist", "MyAnimeList"],
  ];
  return (
    <div className="grid grid-cols-2 gap-2">
      {providers.map(([via, label]) => (
        <a
          key={via}
          href={passkeyStartHref(redirectTo, { via })}
          aria-label={label}
          className="flex h-11 items-center justify-center gap-2 rounded-lg border border-white/[0.08] bg-white/[0.03] px-3 text-sm font-medium text-white/90 transition-colors hover:border-[#8B5CF6]/50 hover:bg-white/[0.07]"
        >
          <ProviderMark provider={via} className="h-[18px] w-[18px] shrink-0" />
          <span className="truncate">{label}</span>
        </a>
      ))}
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div className="h-64 rounded-xl bg-white/[0.04] animate-pulse" />}>
      <LoginForm />
    </Suspense>
  );
}
