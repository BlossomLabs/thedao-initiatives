import { useRound, useVoteBase } from "~/lib/vote-round";
import { useEffect, useRef, useState } from "react";
import { BADGE_GLOW_EVENT } from "~/lib/badge-glow";
import { BadgeHolderMark, BadgeHolderNote } from "~/components/ui/Badge";
import { Wallet } from "lucide-react";
import { useNavigate } from "react-router";
import { useWallet } from "~/context/wallet";
import { sessionKey, useSession } from "~/context/session";
import { useProfileDialog } from "~/context/profile-dialog";
import { useWalletPicker } from "~/context/wallet-picker";
import { useIdentity } from "~/hooks/use-identity";
import { useMyBadges } from "~/hooks/use-vote";
import { useWithdrawals } from "~/hooks/use-withdrawals";
import { standing } from "@shared/withdrawals";
import { roundDeployed } from "../../../shared/vote/manifest";
import { useRoundLoaded } from "~/lib/vote-round";
import { Avatar } from "./Avatar";
import WalletMenu, { type WalletMenuItem } from "./WalletMenu";
import { shortAddr } from "~/lib/format";
import { cn } from "~/lib/utils";

/**
 * Top-bar wallet button. Disconnected: opens the shared wallet chooser;
 * connecting signs in with Ethereum in the same step. A connected wallet
 * without a session can retry signing in. Signed in: account menu with
 * name/picture, sessions, sign out (to switch wallets: sign out, then connect).
 */
export default function ConnectButton() {
  const { address, isConnected } = useWallet();
  const { session, me, connecting, signingIn, signOut } = useSession();
  // Wallet access alone does not grant a signed-in session.
  const signedIn = Boolean(
    isConnected && address && session && session.address.toLowerCase() === address.toLowerCase(),
  );
  const identity = useIdentity(address);
  // The badges this account votes with in the current round (none: no Vote item).
  // An admin's test round can stand in for the built-in one: ask which once signed in.
  const roundKnown = useRoundLoaded(signedIn);
  const ROUND = useRound();
  const voteBase = useVoteBase();
  const voteBadges = useMyBadges(
    signedIn ? session!.address : null,
    roundKnown && roundDeployed(ROUND),
  );
  // Asked only for an account with donations to take back. The withdrawals page changes the
  // same data, so the count goes down with each decision.
  const returning = signedIn && Boolean(me?.hasWithdrawals);
  const { data: withdrawals } = useWithdrawals(address ?? null, { enabled: returning });
  const undecided = withdrawals?.items.filter((w) =>
    standing(w, withdrawals.deadline, Date.now() / 1000).state === "open"
  ).length;
  const { profileOpen, openProfile } = useProfileDialog();
  const { openWalletPicker, walletPickerOpen } = useWalletPicker();
  const navigate = useNavigate();
  const [menu, setMenu] = useState<"none" | "account">("none");
  const [copied, setCopied] = useState(false);
  const copyAddress = () => {
    if (!address) return;
    navigator.clipboard.writeText(address).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };
  // Set on a fresh sign-in; consumed once the identity lookups have settled.
  const [promptPending, setPromptPending] = useState(false);
  const who = sessionKey(session);
  const lastKey = useRef(who);

  // Detect a sign-in made in this page (a stored session on reload is not one).
  // Skipped while the dialog itself triggered the sign-in on save.
  // The Badge holder mark's entrance, played once: a pop after a sign-in in
  // this page, a glow when the page loads signed in.
  const [entrance, setEntrance] = useState<"pop" | "glow" | null>("glow");
  useEffect(() => {
    if (who && who !== lastKey.current) {
      if (!profileOpen) setPromptPending(true);
      setEntrance("pop");
    }
    lastKey.current = who;
  }, [who, profileOpen]);
  // A ballot of theirs counted: the glow again (restarted if it is playing).
  useEffect(() => {
    let id = 0;
    const glow = () => {
      setEntrance(null);
      cancelAnimationFrame(id);
      id = requestAnimationFrame(() => setEntrance("glow"));
    };
    globalThis.addEventListener(BADGE_GLOW_EVENT, glow);
    return () => {
      globalThis.removeEventListener(BADGE_GLOW_EVENT, glow);
      cancelAnimationFrame(id);
    };
  }, []);

  // Once signed in: if ENS and the site profile still leave the name or the
  // picture unset, offer to complete them.
  useEffect(() => {
    if (!promptPending || identity.loading) return;
    if (!session || !address || session.address.toLowerCase() !== address.toLowerCase()) return;
    setPromptPending(false);
    // Voters' name and picture are set for them (#140): nothing to complete.
    if (identity.avatarFromBadge || (identity.hasName && identity.hasAvatar)) return;
    openProfile(true);
  }, [
    promptPending,
    identity.loading,
    identity.hasName,
    identity.hasAvatar,
    identity.avatarFromBadge,
    session,
    address,
    openProfile,
  ]);

  function onClick() {
    if (connecting || signingIn) {
      openWalletPicker();
      return;
    }
    if (signedIn) {
      setMenu(menu === "account" ? "none" : "account");
      return;
    }
    // Also when a wallet is connected without a session (restored connection,
    // expired session, refused signature): the chooser lists that wallet, and
    // picking it retries SIWE without a new permission request, but any other
    // wallet or email stays reachable.
    openWalletPicker();
  }

  const accountItems: WalletMenuItem[] = [
    // The connected address, click to copy (Griff, 2026-09-12); the "(admin)"
    // tag and the check mark mark the signed-in session on the same row.
    // Stays open to show "Copied".
    ...(address
      ? [{
        key: "addr",
        label: (copied ? "Copied" : shortAddr(address)) + (session?.isAdmin ? " (admin)" : ""),
        title: address,
        lucide: "copy" as const,
        mono: true,
        keepOpen: true,
        active: Boolean(session),
        onClick: copyAddress,
      }]
      : []),
    ...(session?.isAdmin
      ? [{
        key: "admin",
        label: "Admin panel",
        lucide: "admin" as const,
        onClick: () => void navigate("/admin"),
      }]
      : []),
    ...(session
      ? [{
        key: "mine",
        label: "My initiatives",
        lucide: "list" as const,
        onClick: () => void navigate("/mine"),
      }]
      : []),
    ...(signedIn && voteBadges.data?.length
      ? [{
        key: "vote",
        label: "Vote",
        lucide: "vote" as const,
        onClick: () => void navigate(`${voteBase}/ballot`),
      }]
      : []),
    ...(returning
      ? [{
        key: "withdrawals",
        label: "Withdrawals",
        count: undecided,
        lucide: "coins" as const,
        onClick: () => void navigate("/withdrawals"),
      }]
      : []),
    // Voters can't change their name or picture (#140): no item for them.
    ...(identity.avatarFromBadge ? [] : [{
      key: "name",
      label: identity.nameFromEns && identity.avatarLocked
        ? "Your name and picture"
        : identity.hasName
        ? (identity.avatarLocked ? "Change display name" : "Change name or picture")
        : "Set a display name",
      lucide: "edit" as const,
      onClick: () => openProfile(false),
    }]),
    {
      key: "sessions",
      label: "Manage sessions",
      lucide: "list",
      onClick: () => void navigate("/sessions"),
    },
    {
      key: "out",
      label: session ? "Sign out" : "Disconnect wallet",
      lucide: "power",
      danger: true,
      separator: true,
      onClick: () => void signOut(),
    },
  ];

  const badge = signedIn && me?.isBadgeHolder;
  return (
    <div className="relative">
      <button
        type="button"
        className={cn("btn btn-wallet group", signedIn && "connected")}
        onClick={onClick}
        aria-haspopup={signedIn ? "menu" : "dialog"}
        aria-expanded={signedIn ? menu !== "none" : walletPickerOpen}
      >
        {signedIn
          ? (
            // A badge holder's mark sits on the avatar's corner, as on a profile picture.
            <span className={cn("relative flex-none", badge && "mr-1.5")}>
              <Avatar src={identity.avatar} size={20} />
              {badge && (
                <BadgeHolderMark
                  onAnimationEnd={() => setEntrance(null)}
                  className={cn(
                    "absolute -bottom-1.5 -right-2 size-4 drop-shadow-[0_0_1px_rgba(0,0,0,.6)] motion-safe:transition-[scale,filter] motion-safe:duration-300 motion-safe:ease-[cubic-bezier(.34,1.56,.64,1)] group-hover:drop-shadow-[0_0_5px_rgba(242,193,78,.85)] motion-safe:group-hover:scale-125",
                    entrance === "pop" && "motion-safe:animate-badge-pop",
                    entrance === "glow" && "motion-safe:animate-badge-glow",
                  )}
                />
              )}
            </span>
          )
          : <Wallet className="size-4 opacity-80" />}
        {connecting || signingIn
          ? "Check your wallet…"
          : signedIn
          ? identity.name
          : isConnected
          ? "Sign in"
          : "Connect wallet"}
      </button>
      <WalletMenu
        open={menu === "account"}
        items={accountItems}
        onClose={() => setMenu("none")}
        header={badge && (
          <BadgeHolderNote className="mb-1 border-b border-white/10 px-3 pb-2.5 pt-2" />
        )}
      />
    </div>
  );
}
