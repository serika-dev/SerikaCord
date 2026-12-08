"use client";

import { useState, useEffect } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { X, Plus, Check, ChevronLeft, LogOut, ShieldCheck } from "lucide-react";
import { normalizeTwoFactorInput, twoFactorStepForLoginCode } from "@/lib/accountsHandoff";
import { useGT } from "gt-next";
import { cn, cdnImage } from "@/lib/utils";
import {
  type SavedAccountSummary,
  fetchSavedAccounts,
  removeSavedAccount,
} from "@/lib/services/savedAccountsCookie";
import { clearMessageCache } from "@/lib/chat/messageCache";
import { registerForPush, unregisterPush } from "@/lib/native/push";

// Only accounts with a saved token (switchable), one per username.
function switchableAccounts(list: SavedAccountSummary[]): SavedAccountSummary[] {
  const seen = new Set<string>();
  return list
    .filter((a) => a.switchable)
    .filter((a) => {
      const key = a.username.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export function SwitchAccountsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { user, login, logout } = useAuth();
  const gt = useGT();
  const [accounts, setAccounts] = useState<SavedAccountSummary[]>([]);
  const [mode, setMode] = useState<"list" | "login">("list");
  const [selectedAccount, setSelectedAccount] = useState<SavedAccountSummary | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  // Two-step verification: the password was right, now the authenticator code.
  const [twoFactor, setTwoFactor] = useState(false);
  const [twoFactorCode, setTwoFactorCode] = useState("");
  const [error, setError] = useState("");
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    if (open) {
      let cancelled = false;
      // The saved_accounts cookie is HttpOnly; ask the server for the token-free list.
      void fetchSavedAccounts().then((list) => {
        if (!cancelled) setAccounts(switchableAccounts(list));
      });
      setMode("list");
      setSelectedAccount(null);
      setError("");
      setPassword("");
      setTwoFactor(false);
      setTwoFactorCode("");
      return () => {
        cancelled = true;
      };
    }
  }, [open]);

  const handleSelectAccount = async (account: SavedAccountSummary) => {
    setIsLoading(true);
    setError("");
    try {
      // Server handles saving current account before switching

      // Use server endpoint to switch accounts
      if (account.switchable) {
        // Like signing out: this phone stops getting the old account's pushes
        // and drops its encrypted-preview key (needs the old session, so first).
        await unregisterPush().catch(() => {});
        const response = await fetch("/api/auth/switch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: account.email }),
        });

        if (!response.ok) {
          void registerForPush();
          const data = await response.json();
          throw new Error(data.error || gt("Failed to switch account"));
        }

        onOpenChange(false);
        // Clear cached messages from the previous account before reloading
        // to prevent cross-account message leakage via localStorage SWR cache.
        clearMessageCache();
        // Full reload to refresh all context (servers, DMs, etc.)
        window.location.reload();
      } else {
        // Fallback to password login if no token
        setSelectedAccount(account);
        setEmail(account.email);
        setPassword("");
        setError("");
        setMode("login");
      }
    } catch (err: unknown) {
      setError((err instanceof Error && err.message) || gt("Failed to switch account"));
    } finally {
      setIsLoading(false);
    }
  };

  const handleLogin = async () => {
    if (!email.trim() || !password.trim()) {
      setError(gt("Please enter your password"));
      return;
    }
    const code = twoFactor ? normalizeTwoFactorInput(twoFactorCode) : "";
    if (twoFactor && !code) {
      setError(gt("Enter the code from your authenticator app."));
      return;
    }

    setIsLoading(true);
    setError("");

    try {
      // Server handles saving current account before login. This phone
      // first stops the old account's pushes and encrypted-preview key.
      await unregisterPush().catch(() => {});
      try {
        await login(email.trim(), password.trim(), code || undefined);
      } catch (err) {
        void registerForPush();
        throw err;
      }

      onOpenChange(false);
      // Clear cached messages from the previous account before reloading.
      clearMessageCache();
      // Full reload to refresh all context (servers, DMs, etc.)
      window.location.reload();
    } catch (err: unknown) {
      const step = twoFactorStepForLoginCode((err as { code?: unknown } | null)?.code);
      if (step) {
        setTwoFactor(true);
        setTwoFactorCode("");
        setError(step === "invalid" ? gt("That code didn't work. Enter a new code from your authenticator app, or one of your backup codes.") : "");
      } else {
        setError((err instanceof Error && err.message) || gt("Failed to login"));
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleRemoveAccount = async (accountEmail: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const emailLower = accountEmail.toLowerCase();
    setAccounts((prev) => prev.filter((a) => a.email.toLowerCase() !== emailLower));
    const updated = await removeSavedAccount(accountEmail);
    setAccounts(switchableAccounts(updated ?? (await fetchSavedAccounts())));
  };

  const handleLogoutAndSwitch = async () => {
    setIsLoading(true);
    try {
      await logout();
      clearMessageCache();
      onOpenChange(false);
      window.location.href = "/login";
    } catch {
      setIsLoading(false);
    }
  };

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={gt("Switch accounts")}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onClick={() => onOpenChange(false)}
    >
      <div
        className="w-[400px] max-w-[95vw] bg-[#111214] rounded-xl shadow-2xl border border-[#1e1f22] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-[#1e1f22]">
          <div className="flex items-center gap-2">
            {mode === "login" && (
              <button
                onClick={() => {
                  setMode("list");
                  setSelectedAccount(null);
                  setError("");
                  setTwoFactor(false);
                  setTwoFactorCode("");
                }}
                className="p-1 rounded hover:bg-[var(--bg-hover)] transition-colors"
              >
                <ChevronLeft className="w-5 h-5 text-[var(--text-secondary)]" />
              </button>
            )}
            <h2 className="text-lg font-bold text-[var(--text-primary)]">
              {mode === "list" ? gt("Switch Accounts") : gt("Login to {name}", { name: selectedAccount?.displayName || selectedAccount?.username || email })}
            </h2>
          </div>
          <button
            onClick={() => onOpenChange(false)}
            className="p-1 rounded hover:bg-[var(--bg-hover)] transition-colors"
          >
            <X className="w-5 h-5 text-[var(--text-secondary)]" />
          </button>
        </div>

        {/* Content */}
        <div className="p-5">
          {mode === "list" ? (
            <div className="space-y-2">
              {/* Current account */}
              {user && (
                <div className="flex items-center gap-3 p-3 rounded-lg bg-[#1e1f22] border border-[var(--app-accent)]/30">
                  <div className="relative">
                    <Avatar className="w-10 h-10">
                      <AvatarImage src={cdnImage(user.avatar)} />
                      <AvatarFallback className="bg-[var(--app-accent)] text-[var(--text-on-accent)] text-sm">
                        {user.displayName?.charAt(0).toUpperCase() || "?"}
                      </AvatarFallback>
                    </Avatar>
                    <div className="absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 rounded-full bg-[#57F287] border-2 border-[#1e1f22]" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-semibold text-white truncate">{user.displayName}</div>
                    <div className="text-xs text-[var(--text-secondary)] truncate">@{user.username}</div>
                  </div>
                  <Check className="w-5 h-5 text-[#57F287] flex-shrink-0" />
                </div>
              )}

              {error && (
                <div className="text-sm text-red-400 bg-red-500/10 rounded p-2">{error}</div>
              )}

              {/* Saved accounts */}
              {accounts
                .filter((a) => {
                  const currentEmail = user?.email || `${user?.username}@serika.dev`;
                  return a.email.toLowerCase() !== currentEmail.toLowerCase() && a.username.toLowerCase() !== user?.username?.toLowerCase();
                })
                .map((account) => (
                  <div
                    key={account.email}
                    className="group relative"
                  >
                    <button
                      onClick={() => void handleSelectAccount(account)}
                      disabled={isLoading}
                      className="w-full flex items-center gap-3 p-3 rounded-lg hover:bg-[var(--bg-hover)] transition-colors text-left disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <Avatar className="w-10 h-10">
                        <AvatarImage src={cdnImage(account.avatar)} />
                        <AvatarFallback className="bg-[var(--app-accent)] text-[var(--text-on-accent)] text-sm">
                          {account.displayName?.charAt(0).toUpperCase() || account.username.charAt(0).toUpperCase()}
                        </AvatarFallback>
                      </Avatar>
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-semibold text-[var(--text-primary)] truncate">{account.displayName || account.username}</div>
                        <div className="text-xs text-[var(--text-secondary)] truncate">@{account.username}</div>
                      </div>
                    </button>
                    <button
                      onClick={(e) => void handleRemoveAccount(account.email, e)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 p-1.5 rounded opacity-0 group-hover:opacity-100 hover:bg-[#2a2a2a] transition-all"
                      title={gt("Remove account")}
                    >
                      <X className="w-4 h-4 text-[var(--text-secondary)] hover:text-red-400" />
                    </button>
                  </div>
                ))}

              {/* Add new account */}
              <button
                onClick={() => {
                  setMode("login");
                  setSelectedAccount(null);
                  setEmail("");
                  setPassword("");
                  setTwoFactor(false);
                  setTwoFactorCode("");
                  setError("");
                }}
                className="w-full flex items-center gap-3 p-3 rounded-lg hover:bg-[var(--bg-hover)] transition-colors text-left"
              >
                <div className="w-10 h-10 rounded-full bg-[#1e1f22] flex items-center justify-center">
                  <Plus className="w-5 h-5 text-[var(--text-secondary)]" />
                </div>
                <span className="text-sm font-medium text-[var(--text-secondary)]">{gt("Add an account")}</span>
              </button>

              {/* Divider */}
              <div className="h-px bg-[#1e1f22] my-3" />

              {/* Log out */}
              <button
                onClick={handleLogoutAndSwitch}
                disabled={isLoading}
                className="w-full flex items-center gap-3 p-3 rounded-lg hover:bg-red-500/10 transition-colors text-left"
              >
                <div className="w-10 h-10 rounded-full bg-[#1e1f22] flex items-center justify-center">
                  <LogOut className="w-5 h-5 text-red-400" />
                </div>
                <span className="text-sm font-medium text-red-400">{gt("Log out of {name}", { name: user?.displayName || gt("current account") })}</span>
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              {selectedAccount && (
                <div className="flex items-center gap-3 p-3 rounded-lg bg-[#1e1f22]">
                  <Avatar className="w-12 h-12">
                    <AvatarImage src={cdnImage(selectedAccount.avatar)} />
                    <AvatarFallback className="bg-[var(--app-accent)] text-[var(--text-on-accent)]">
                      {selectedAccount.displayName?.charAt(0).toUpperCase() || selectedAccount.username.charAt(0).toUpperCase()}
                    </AvatarFallback>
                  </Avatar>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-semibold text-[var(--text-primary)] truncate">{selectedAccount.displayName || selectedAccount.username}</div>
                    <div className="text-xs text-[var(--text-secondary)] truncate">{selectedAccount.email}</div>
                  </div>
                </div>
              )}

              {twoFactor ? (
                <div className="space-y-3">
                  <div className="flex items-start gap-2.5 rounded-lg bg-[#1e1f22] p-3">
                    <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[var(--app-accent)]" aria-hidden />
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-[var(--text-primary)]">{gt("Two-step verification")}</div>
                      <div className="text-xs text-[var(--text-secondary)]">
                        {gt("Enter the 6-digit code from your authenticator app, or one of your backup codes.")}
                      </div>
                    </div>
                  </div>
                  <div>
                    <label htmlFor="switch-2fa-code" className="block text-xs font-bold uppercase text-[var(--text-secondary)] mb-1.5">{gt("Verification code")}</label>
                    <input
                      id="switch-2fa-code"
                      value={twoFactorCode}
                      onChange={(e) => setTwoFactorCode(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void handleLogin();
                      }}
                      autoComplete="one-time-code"
                      autoCapitalize="characters"
                      spellCheck={false}
                      maxLength={32}
                      className="w-full px-3 py-2 rounded bg-[var(--app-surface-alt)] text-center font-mono text-base tracking-[0.3em] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] border border-[var(--border-strong)] focus:outline-none focus:border-[var(--app-accent)] transition-colors"
                      placeholder="123456"
                      autoFocus
                    />
                  </div>
                </div>
              ) : (
              <>
              {!selectedAccount && (
                <div>
                  <label className="block text-xs font-bold uppercase text-[var(--text-secondary)] mb-1.5">{gt("Email")}</label>
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="w-full px-3 py-2 rounded bg-[var(--app-surface-alt)] text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] border border-[var(--border-strong)] focus:outline-none focus:border-[var(--app-accent)] transition-colors"
                    placeholder={gt("email@example.com")}
                    autoFocus
                  />
                </div>
              )}

              <div>
                <label className="block text-xs font-bold uppercase text-[var(--text-secondary)] mb-1.5">{gt("Password")}</label>
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleLogin();
                  }}
                  className="w-full px-3 py-2 rounded bg-[var(--app-surface-alt)] text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] border border-[var(--border-strong)] focus:outline-none focus:border-[var(--app-accent)] transition-colors"
                  placeholder={gt("Password")}
                  autoFocus={!!selectedAccount}
                />
              </div>
              </>
              )}

              {error && (
                <div className="text-sm text-red-400 bg-red-500/10 rounded p-2">{error}</div>
              )}

              <button
                onClick={() => void handleLogin()}
                disabled={isLoading || !password.trim() || (twoFactor && !twoFactorCode.trim())}
                className={cn(
                  "w-full py-2.5 rounded-lg font-medium text-sm transition-all",
                  isLoading || !password.trim() || (twoFactor && !twoFactorCode.trim())
                    ? "bg-[#1e1f22] text-[var(--text-muted)] cursor-not-allowed"
                    : "bg-[var(--app-accent)] text-[var(--text-on-accent)] hover:brightness-110"
                )}
              >
                {isLoading ? gt("Logging in...") : twoFactor ? gt("Verify and sign in") : gt("Login")}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
