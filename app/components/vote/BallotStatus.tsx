import { useEffect, useRef, useState } from "react";
import Stamp from "~/components/ui/Stamp";
import { Check, Clock, ExternalLink, Info } from "lucide-react";
import { Link } from "react-router";
import type { BallotPhase } from "~/lib/vote-flow";
import { cn } from "~/lib/utils";
import { timeLeft, useNow, When } from "~/components/vote/When";

/** The chain the round's ballots are recorded on: the real vote's, or a test vote's. */
export type VoteChain = "Ethereum" | "Sepolia";
/** A ballot's transaction on Blockscout, the explorer the site links everywhere. */
export const explorerTx = (hash: string, chain: VoteChain = "Sepolia") =>
  `https://${chain === "Ethereum" ? "eth" : "eth-sepolia"}.blockscout.com/tx/${hash}`;

/** Who sends it to the chain: TheDAO's relayer, or the voter's own wallet. */
export type SendRoute = "relay" | "own";

/** Sending a ballot, by either route: sign, send, then mined and checked to be the
 * ballot signed. Each moment has a title and a line, no stepper. The button stays: disabled while waiting, saying for
 * what; at the end, what can be done next. Ends counted, or says why not, with the
 * transaction when there is one. */
export default function BallotStatus(
  {
    phase,
    route,
    chain = "Sepolia",
    upToDate,
    canSend,
    sendLabel,
    resultsHref,
    onSend,
    onSelfSend,
    onRetry,
    onSeeBallot,
    onBlocked,
    onStopWaiting,
    firstBallotBy,
  }: {
    phase: BallotPhase;
    /** The route of the send in progress (or the last one). */
    route: SendRoute;
    chain?: VoteChain;
    /** The ballot on screen is the one that counts on the chain. */
    upToDate: boolean;
    /** The ballot can be sent now (something placed, the rules kept, nothing running). */
    canSend: boolean;
    /** The button's text when ready: "Send my ballot", "Resend my ballot". */
    sendLabel: string;
    resultsHref: string;
    onSend: () => void;
    onSelfSend: () => void;
    onRetry: () => void;
    /** Back to the page that shows the ballot that counts (where a send lands). */
    onSeeBallot?: () => void;
    /** The send button, while the ballot can't be sent, hovered (`scroll` false) or
     * tapped (`scroll` true): show why. */
    onBlocked?: (scroll: boolean) => void;
    /** Waiting for gas: stop, nothing is sent. */
    onStopWaiting?: () => void;
    /** This badge has no ballot that counts yet: the earliest S-Tier can settle, after
     * which first ballots are refused (unix seconds). */
    firstBallotBy?: number;
  },
) {
  // Which step was running when it failed: a failure without a transaction was at Sign or
  // at Send, whichever this page saw last; not seen (a fresh page), at Send, where Retry
  // keeps the signature.
  const lastActive = useRef<"signing" | "relaying">("relaying");
  if (phase.kind === "signing" || phase.kind === "relaying") lastActive.current = phase.kind;

  const own = route === "own";
  const tx = "hash" in phase && phase.hash && phase.hash !== "0x" ? phase.hash : undefined;
  /** The transaction, under the message in its box (the counted box says it in its text). */
  const txLink = tx && (
    <a
      href={explorerTx(tx, chain)}
      target="_blank"
      rel="noreferrer"
      className="text-white/55 no-underline [font-feature-settings:'calt'_0] hover:text-white hover:underline"
    >
      Transaction {tx.slice(0, 6)}…{tx.slice(-4)} on {chain}
      <ExternalLink className="ml-0.5 inline size-3.5 align-[-2px]" aria-hidden="true" />
    </a>
  );
  /** Set when the message's own text links the transaction. */
  let txInText = false;
  const selfSendLink = (
    <button
      type="button"
      disabled={!canSend}
      onClick={onSelfSend}
      // On the right, alone or after a note.
      className="ml-auto text-dao-green underline-offset-2 hover:underline disabled:text-white/35 disabled:no-underline"
    >
      Send it yourself, from your wallet
    </button>
  );

  let tone: "plain" | "good" | "bad" | "wait" = "plain";
  let title: string | null = null;
  let body: React.ReactNode = null;
  let button: {
    text: string;
    on?: () => void;
    busy?: boolean;
    good?: boolean;
    /** Off because the ballot can't be sent as it is: it still answers, saying why. */
    blocked?: boolean;
  } = {
    text: sendLabel,
  };
  let foot: React.ReactNode = null;
  /** Under the message: the gas price while a ballot waits for it. */
  let extra: React.ReactNode = null;
  /** Signing, or waiting for the send to land. */
  const busy = ["signing", "relaying", "waiting", "gas"].includes(phase.kind);

  const ready = () => {
    button = { text: sendLabel, on: canSend ? onSend : undefined, blocked: !canSend };
    foot = selfSendLink;
  };

  switch (phase.kind) {
    case "signing":
      title = "Sign the ballot in your wallet";
      body = own
        ? "The first of two requests. It’s a signature, not a payment."
        : "It’s a signature, not a payment. If you decline, nothing is sent.";
      button = { text: "Waiting for your signature…", busy: true };
      foot = <span>Don’t see it? Open your wallet.</span>;
      break;
    case "relaying":
      if (own) {
        title = "Confirm the transaction in your wallet";
        body = "Confirm the transaction to record your ballot. You pay the gas.";
        button = { text: "Waiting for you to confirm…", busy: true };
        foot = <span>If you reject it, nothing is sent.</span>;
        break;
      }
    // falls through: TheDAO's relayer sends it too fast to read, so its moment reads as
    // the wait for the chain (with nothing to link yet).
    case "waiting":
      title = `Waiting for ${chain} to record it`;
      body = "Once it’s mined, the site checks it’s the ballot you signed. Usually under a minute.";
      button = { text: `Waiting for ${chain}…`, busy: true };
      foot = phase.kind === "waiting" && (
        <>
          <span>
            Already sent. The tally checks whether it counts after it is recorded, even if you close
            this page.
          </span>
        </>
      );
      break;
    case "gas": {
      const cap = gweiText(phase.cap, false);
      const low = phase.fee !== null && phase.fee <= phase.cap;
      if (low) {
        title = "Gas is low enough: sending your ballot";
        body = "TheDAO’s relayer is sending it now.";
        button = { text: "Sending…", busy: true };
      } else {
        title = "Waiting for gas to be cheaper";
        body =
          `TheDAO pays the gas for your ballot when ${chain} costs ${cap} gwei or less. It sends it the moment gas drops.`;
        button = { text: `Waiting for gas below ${cap} gwei…`, busy: true };
        foot = (
          <>
            {onStopWaiting && (
              <button
                type="button"
                onClick={onStopWaiting}
                className="text-white/72 underline underline-offset-2 hover:text-white"
              >
                Stop waiting
              </button>
            )}
            <button
              type="button"
              onClick={onSelfSend}
              className="ml-auto text-dao-green underline-offset-2 hover:underline"
            >
              Send it now from your wallet (you pay the gas)
            </button>
          </>
        );
      }
      extra = (
        <div className="mt-3 space-y-3">
          <GasGauge fee={phase.fee} cap={phase.cap} />
          <p className="m-0 flex items-start gap-2.5 rounded-xl border border-dao-sky/45 bg-dao-sky/[.08] px-3.5 py-3 text-[13.5px] leading-normal text-[#c7ecfd]">
            <Info className="mt-px size-[18px] flex-none text-dao-sky" aria-hidden="true" />
            {low
              ? (
                <span>
                  <strong className="font-semibold text-white">
                    Keep this page open a few more seconds,
                  </strong>{" "}
                  until it’s sent.
                </span>
              )
              : (
                <span>
                  <strong className="font-semibold text-white">
                    Keep this page open while it waits.
                  </strong>{" "}
                  If you close it, your ballot isn’t sent. You can come back later and send it
                  again.{firstBallotBy === undefined && " Your earlier ballot keeps counting."}
                </span>
              )}
          </p>
          {!low && firstBallotBy !== undefined && <FirstBallotDeadline at={firstBallotBy} />}
        </div>
      );
      break;
    }
    case "recorded":
      title = `Recorded on ${chain}`;
      body =
        "Waiting for the tally to accept this ballot. Your earlier accepted ballot counts until then.";
      button = { text: "Awaiting tally…", busy: true };
      break;
    case "rejected":
      tone = "bad";
      title = phase.reason === "superseded"
        ? "A newer ballot replaced this submission"
        : "The tally did not accept this revision";
      body =
        "Review your ballot and send a new revision. Your latest accepted ballot is the one that counts.";
      button = { text: sendLabel, on: canSend ? onSend : undefined, blocked: !canSend };
      break;
    case "late":
      title = "It landed after voting closed";
      body =
        `${chain} recorded it after the vote had ended, so it doesn’t count. The ballot that counted before is the one in the result.`;
      button = { text: "Voting has closed" };
      foot = (
        <Link to={resultsHref} className="text-dao-green underline-offset-2 hover:underline">
          See the result
        </Link>
      );
      break;
    case "failed": {
      const slow = /too long/i.test(phase.reason);
      if (tx && slow) {
        tone = "wait";
        title = `${chain} is taking long`;
        body =
          "It was sent but isn’t mined yet, and it may still land. Check before sending again, so it isn’t sent twice.";
        button = { text: "Check again", on: onRetry };
        foot = <span>Your earlier ballot counts until then.</span>;
      } else if (tx) {
        tone = "bad";
        title = `${chain} refused it`;
        body = `${phase.reason} It doesn’t count; your earlier ballot still does.`;
        button = { text: "Retry", on: onRetry };
        foot = <span>Retry checks the chain first.</span>;
      } else if (lastActive.current === "relaying") {
        tone = "bad";
        title = "It never left";
        body = `${
          own ? "It couldn’t be sent" : "TheDAO couldn’t send it"
        }: ${phase.reason} No transaction was made, and your earlier ballot still counts.`;
        button = { text: "Retry", on: onRetry };
        foot = (
          <>
            <span>Retry keeps your signature.</span>
            {canSend && selfSendLink}
          </>
        );
      } else {
        tone = "bad";
        title = "It couldn’t be signed";
        body = `${phase.reason} Nothing was sent.`;
        button = { text: "Try again", on: canSend ? onSend : undefined };
        foot = canSend && selfSendLink;
      }
      break;
    }
    case "counted":
      if (!upToDate) {
        ready();
        break;
      }
    // falls through: what counts is what's on screen
    case "idle":
      if (phase.kind === "idle" && phase.note) {
        title = "Nothing was sent";
        body =
          `${phase.note} Your ballot is as you left it; your earlier one, if any, still counts.`;
        button = { text: sendLabel, on: canSend ? onSend : undefined, blocked: !canSend };
        foot = selfSendLink;
        break;
      }
      if (upToDate) {
        tone = "good";
        title = "Your ballot counts";
        txInText = true;
        // Where it was recorded, linked to its transaction when this page saw the send.
        body = (
          <>
            Your ballot was recorded on {tx
              ? (
                <a
                  href={explorerTx(tx, chain)}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`${chain}, transaction ${tx.slice(0, 6)}…${tx.slice(-4)}`}
                  className="text-dao-green no-underline underline-offset-2 hover:underline"
                >
                  {chain}
                  <ExternalLink
                    className="ml-0.5 inline size-3.5 align-[-2px]"
                    aria-hidden="true"
                  />{" "}
                  <span className="text-white/55 [font-feature-settings:'calt'_0]">
                    ({tx.slice(0, 6)}…{tx.slice(-4)})
                  </span>
                </a>
              )
              : chain}
            .
            <br />
            You can still adjust your ballot and resubmit.
          </>
        );
        // Where a send lands: the ballot that counts. Without that page, it just counts.
        button = onSeeBallot
          ? { text: "See my ballot", on: onSeeBallot }
          : { text: "Counted", good: true };
        foot = (
          <>
            {!onSeeBallot && (
              <Link to={resultsHref} className="text-dao-green underline-offset-2 hover:underline">
                See the live results
              </Link>
            )}
          </>
        );
        break;
      }
      ready();
      break;
  }

  return (
    <div role="status" data-send-tone={tone}>
      {
        // The message above the button grows and shrinks smoothly, so the button glides
        // rather than jumps; while it runs it keeps one height, so it doesn't move at all.
      }
      <Grow>
        {title && (
          <div
            key={phase.kind}
            className={cn(
              "flex items-start gap-3 motion-safe:animate-[notice-in_0.25s_ease-out]",
              // Signing and waiting: the same height (a title, two lines), the button stays put.
              busy && "min-h-[4.5rem]",
              tone === "good" && "rounded-xl border border-dao-green/40 bg-dao-green/[.08] p-3",
              tone === "bad" && "rounded-xl border border-[#f08a5d]/40 bg-[#f08a5d]/[.07] p-3",
              tone === "wait" && "rounded-xl border border-vote/40 bg-vote/[.07] p-3",
            )}
          >
            {tone === "good" && (
              // Just counted (a send seen here): the stamp presses down, glowing green.
              <Stamp
                tone="good"
                className={phase.kind === "counted" ? "animate-stamp-press" : undefined}
              >
                Counted
              </Stamp>
            )}
            <div className="min-w-0 space-y-1">
              <p className="m-0 font-inter-tight text-[16px] font-semibold text-white">{title}</p>
              <p className="m-0 text-[13.5px] leading-relaxed text-white/72">{body}</p>
              {txLink && !txInText && <p className="m-0 text-[13px]">{txLink}</p>}
              {extra}
            </div>
          </div>
        )}
      </Grow>
      <button
        type="button"
        // A blocked button stays focusable and answers (aria-disabled): a tap scrolls to
        // why, a hover points at it.
        disabled={!button.on && !(button.blocked && onBlocked)}
        aria-disabled={!button.on || undefined}
        onClick={button.on ?? (button.blocked ? () => onBlocked?.(true) : undefined)}
        onPointerEnter={(e) => {
          if (!button.on && button.blocked && e.pointerType === "mouse") onBlocked?.(false);
        }}
        className={cn(
          // The site's big button (51px, `.btn`): red when it sends.
          "btn w-full",
          button.on
            ? "btn-primary"
            : button.good
            ? "cursor-default border-dao-green/40 bg-dao-green/[.18] text-[#a7e3a5] hover:shadow-none"
            : "cursor-not-allowed hover:border-white/15 hover:shadow-none",
        )}
      >
        {button.busy && (
          <span
            aria-hidden="true"
            className="size-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white"
          />
        )}
        {button.good && <Check className="size-4" aria-hidden="true" />}
        {button.text}
      </button>
      {foot && (
        <div className="mt-3.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[12.5px] text-white/50">
          {foot}
        </div>
      )}
    </div>
  );
}

/** "7", "9.4": gwei with one decimal. Rounded away from the limit (`up` above it), so
 * a price just over it never reads as the limit itself. */
export function gweiText(wei: bigint, up: boolean): string {
  const tenths = Number(wei) / 1e8;
  const n = (up ? Math.ceil(tenths) : Math.floor(tenths)) / 10;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/** The gas price now against the relay's limit: big, with a bar that marks the limit. */
function GasGauge({ fee, cap }: { fee: bigint | null; cap: bigint }) {
  const low = fee !== null && fee <= cap;
  const scale = Math.max(Number(cap) * 2, fee === null ? 0 : Number(fee) * 1.1);
  const pct = (v: bigint) => `${Math.min(100, (Number(v) / scale) * 100)}%`;
  const capText = gweiText(cap, false);
  return (
    <div
      className={cn(
        "space-y-3.5 rounded-2xl border p-4 sm:p-5",
        low ? "border-dao-green/40 bg-dao-green/[.08]" : "border-white/[.08] bg-black/[.16]",
      )}
    >
      <div className="flex items-end justify-between gap-4">
        <div>
          <span className="block text-[12px] uppercase tracking-[.04em] text-white/62">
            Gas now
          </span>
          <span className="flex items-baseline gap-2">
            <span
              className={cn(
                "font-inter-tight text-[64px] font-bold leading-[.95] tracking-[-.03em] tnum sm:text-[76px]",
                low ? "text-dao-green" : "text-white",
              )}
            >
              {fee === null ? "–" : gweiText(fee, !low)}
            </span>
            <span className="text-[20px] font-medium text-white/72">gwei</span>
          </span>
        </div>
        <div className="pb-1.5 text-right">
          <span className="block text-[12px] uppercase tracking-[.04em] text-white/62">
            Sends at
          </span>
          <span className="font-inter-tight text-[22px] font-semibold text-dao-green tnum sm:text-[26px]">
            ≤ {capText} gwei
          </span>
        </div>
      </div>
      <div className="relative h-2 rounded-full bg-white/10" aria-hidden="true">
        <div
          className="absolute inset-y-0 left-0 rounded-full bg-dao-green/35"
          style={{ width: pct(cap) }}
        />
        {fee !== null && (
          <div
            className={cn(
              "absolute inset-y-0 left-0 rounded-full",
              low ? "bg-dao-green" : "bg-white/85",
            )}
            style={{ width: pct(fee) }}
          />
        )}
        <div
          className="absolute -top-[5px] h-[18px] w-0.5 rounded-[1px] bg-dao-green"
          style={{ left: pct(cap) }}
        />
      </div>
      <div className="flex justify-between gap-3 text-[12.5px] text-white/62">
        <span className="flex items-center gap-1.5">
          <span className="size-1.5 rounded-full bg-dao-sky motion-safe:animate-pulse" />
          {fee === null ? "Can’t read the gas price; trying again" : "Checked every 12 seconds"}
        </span>
        {fee !== null && (
          <span className={cn(low && "text-dao-green")}>
            {low ? "Under the limit" : `${gweiText(fee - cap, true)} gwei to go`}
          </span>
        )}
      </div>
    </div>
  );
}

/** A badge's first ballot is refused once S-Tier settles: how long is left, at the least. */
function FirstBallotDeadline({ at }: { at: number }) {
  const now = useNow();
  const left = timeLeft(at - Math.floor(now / 1000));
  if (!left) return null;
  return (
    <div className="flex items-center justify-between gap-4 rounded-xl border border-white/10 bg-white/[.04] px-3.5 py-3">
      <div className="flex min-w-0 items-center gap-2.5">
        <Clock className="size-[18px] flex-none text-white/72" aria-hidden="true" />
        <div className="min-w-0">
          <span className="block text-[13.5px] font-semibold text-white">
            First ballots close when S-Tier settles
          </span>
          <span className="block text-[12.5px] text-white/62">
            <When at={at} /> at the earliest
          </span>
        </div>
      </div>
      <span
        className="flex-none font-inter-tight text-[20px] font-semibold tnum text-white sm:text-[24px]"
        role="timer"
      >
        {left}
      </span>
    </div>
  );
}

/** Its height follows its content's, with a transition: what's below it moves smoothly.
 * The gap to what follows is inside, so an empty one takes no room. */
function Grow({ children }: { children: React.ReactNode }) {
  const inner = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number>();
  useEffect(() => {
    const el = inner.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setHeight(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div
      style={{ height }}
      className="overflow-hidden motion-safe:transition-[height] motion-safe:duration-300 motion-safe:ease-out"
    >
      <div ref={inner} className={cn(children ? "pb-3.5" : "")}>{children}</div>
    </div>
  );
}
