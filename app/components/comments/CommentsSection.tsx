import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MessageSquare } from "lucide-react";
import { useWallet } from "~/context/wallet";
import SectionHeading from "~/components/layout/SectionHeading";
import { QaChip } from "~/components/ui/Badge";
import { sessionKey, useSession } from "~/context/session";
import type { CommentEntry, CommentsResponse } from "~/lib/api-types";
import { myClaimTokens, rememberClaimToken } from "~/lib/claims";
import { cn } from "~/lib/utils";
import {
  adminAction,
  commentsKey,
  expertsKey,
  fetchComments,
  fetchExperts,
  fetchMine,
  mineKey,
  postComment,
  reply,
  report,
  vote,
} from "./api";
import EntryCard from "./EntryCard";
import Composer from "./Composer";
import ReviewCard from "~/components/ratings/ReviewCard";
import { type AdminReview, useReviews } from "~/hooks/use-admin-ratings";

const PAGE = 20;

export default function CommentsSection({ initiativeId, slug, open, feedback = false }: {
  initiativeId: string;
  slug: string;
  open: boolean;
  /** A private raise: what is written here is feedback, and nobody rates it yet. */
  feedback?: boolean;
}) {
  const { session, requireSession } = useSession();
  const { isConnected } = useWallet();
  const qc = useQueryClient();
  const key = commentsKey(slug, sessionKey(session), initiativeId);
  const q = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => fetchComments(slug, signal, !session),
  });
  const [tokens, setTokens] = useState<string[]>(
    () => (typeof localStorage === "undefined" ? [] : myClaimTokens()),
  );
  // Use an opaque cache scope so diagnostic query keys cannot disclose claim credentials.
  const claimScope = useMemo(() => crypto.randomUUID(), [tokens]);
  const mine = useQuery({
    queryKey: mineKey(claimScope),
    queryFn: ({ signal }) => fetchMine(tokens, signal),
    enabled: tokens.length > 0,
  });
  const [sort, setSort] = useState<"top" | "new">("top");
  // Admins only: the private reviews, mixed into the thread below.
  const reviews = useReviews(initiativeId);
  const [shown, setShown] = useState(PAGE);

  const entries = q.data?.entries ?? [];
  const isAdmin = Boolean(session?.isAdmin);
  // The list never waits on the chain. Who holds the ETHSecurity badge, and
  // whether it lets the viewer vote, arrives after it with a request of its own.
  const wallets = entries.some((e) => e.address || e.replies?.some((r) => r.address));
  const badge = useQuery({
    queryKey: expertsKey(slug, sessionKey(session), initiativeId),
    queryFn: ({ signal }) => fetchExperts(slug, signal, !session),
    enabled: q.isSuccess && (wallets || (Boolean(session) && !isAdmin)),
    staleTime: 5 * 60_000,
  });
  const canVote = Boolean(q.data?.viewerCanVote || badge.data?.viewerCanVote) || isAdmin;

  const list = useMemo(() => {
    const experts = new Set(badge.data?.experts ?? []);
    const tagged = (c: CommentEntry): CommentEntry => ({
      ...c,
      roles: experts.has(c.address.toLowerCase()) && !c.roles.includes("EXPERT")
        ? [...c.roles, "EXPERT"]
        : c.roles,
      replies: c.replies?.map(tagged),
    });
    const l = entries.map(tagged);
    l.sort((a, b) => {
      if (Boolean(a.featured) !== Boolean(b.featured)) return a.featured ? -1 : 1;
      if (a.featured && b.featured) return b.featuredAt - a.featuredAt;
      if (sort === "new") return b.createdAt - a.createdAt;
      return b.votes - a.votes || b.createdAt - a.createdAt;
    });
    return l;
  }, [entries, sort, badge.data]);

  // Newest: everything by date. Top score: the featured, then the reviews that
  // count (newest first), then the rest, and the replaced reviews last.
  type Item = { kind: "comment"; c: CommentEntry } | { kind: "review"; r: AdminReview };
  const items = useMemo((): Item[] => {
    const comments = list.map((c): Item => ({ kind: "comment", c }));
    const rv = [...reviews.reviews].reverse().map((r): Item => ({ kind: "review", r }));
    if (!rv.length) return comments;
    if (sort === "new") {
      const at = (i: Item) => (i.kind === "comment" ? i.c.createdAt : i.r.createdAt);
      return [...comments, ...rv].sort((a, b) => at(b) - at(a));
    }
    const featured = comments.filter((i) => i.kind === "comment" && i.c.featured);
    const rest = comments.filter((i) => i.kind === "comment" && !i.c.featured);
    const current = rv.filter((i) => i.kind === "review" && i.r.current);
    const replaced = rv.filter((i) => i.kind === "review" && !i.r.current);
    return [...featured, ...current, ...rest, ...replaced];
  }, [list, reviews.reviews, sort]);
  const me = session?.address.toLowerCase();

  const held = (mine.data?.held ?? []).filter((h) => !entries.some((e) => e.id === h.id));
  const patch = (fn: (d: CommentsResponse) => CommentsResponse) =>
    qc.setQueryData<CommentsResponse>(key, (d) => (d ? fn(d) : d));
  const refetch = () => void qc.invalidateQueries({ queryKey: ["comments", slug] });

  const onVote = async (id: string, dir: "up" | "down") => {
    await requireSession();
    const r = await vote(id, dir);
    patch((d) => ({
      ...d,
      entries: d.entries.map((e) => (e.id === id ? { ...e, votes: r.votes, myvote: r.myvote } : e)),
    }));
  };
  // A connected wallet replies signed in (connecting signs in; the session
  // cookie does the rest); otherwise the reply carries a name, like an
  // anonymous top-level post.
  const onReply = async (id: string, body: string, name: string) => {
    if (isConnected) await requireSession();
    const r = await reply(id, body, name);
    if (r.claimToken) {
      rememberClaimToken(r.claimToken);
      setTokens(myClaimTokens());
    }
    const added = r.reply;
    if (added) {
      patch((d) => ({
        ...d,
        entries: d.entries.map((e) =>
          e.id === id ? { ...e, answered: r.answered, replies: [...(e.replies ?? []), added] } : e
        ),
      }));
    }
    return r.status;
  };
  const onReport = async (id: string) => {
    await report(id);
  };
  const onAdmin = async (id: string, action: string) => {
    if (
      action === "discard" && !confirm("Discard this comment? It will be removed from the forum.")
    ) return;
    // A failure is thrown to the entry, which says it under its own buttons.
    try {
      await adminAction(id, action);
    } finally {
      refetch();
    }
  };
  const onPost = async (
    body: string,
    name: string,
    website: string,
  ): Promise<string | null> => {
    const r = await postComment(
      slug,
      { initiativeId, body, name, website },
    );
    if (r.status === "published" && r.entry) {
      const entry: CommentEntry = r.entry;
      patch((d) => ({ ...d, entries: [entry, ...d.entries] }));
      return null;
    }
    if (r.claimToken) {
      rememberClaimToken(r.claimToken);
      setTokens(myClaimTokens());
    }
    return "Thanks, your comment is in review.";
  };

  return (
    <section id="qa" className="mt-2">
      <SectionHeading count={items.length || undefined}>Comments</SectionHeading>
      {items.length > 1 && (
        <div className="mb-3.5 inline-flex gap-0.5 rounded-full border border-white/10 bg-[rgba(9,18,30,.55)] p-1">
          {(["top", "new"] as const).map((s) => (
            <button
              key={s}
              type="button"
              className={cn(
                "cursor-pointer rounded-full border-0 px-[15px] py-[7px] font-inter-tight text-[13px] font-semibold transition-all duration-150",
                sort === s
                  ? "bg-dao-green text-[#0d1f14]"
                  : "bg-transparent text-muted hover:text-white",
              )}
              onClick={() => {
                setSort(s);
                setShown(PAGE);
              }}
            >
              {s === "top" ? "Top score" : "Newest"}
            </button>
          ))}
        </div>
      )}
      {q.isError && (
        <p className="alert flex flex-wrap items-center justify-between gap-3" role="alert">
          Comments could not be loaded.
          <button
            type="button"
            className="cursor-pointer border-0 bg-transparent p-0 text-inherit underline"
            onClick={() =>
              void q.refetch()}
          >
            Try again
          </button>
        </p>
      )}
      {!items.length && !held.length && q.isSuccess && (
        <p className="text-muted">Be the first to ask about this initiative.</p>
      )}
      {items.slice(0, shown).map((i) =>
        i.kind === "review"
          ? (
            <ReviewCard
              key={i.r.id}
              r={i.r}
              mine={i.r.address.toLowerCase() === me &&
                Boolean(reviews.tokenIds?.includes(i.r.tokenId))}
              yours={i.r.address.toLowerCase() === me}
              onDelete={() => reviews.remove(i.r.id)}
            />
          )
          : (
            <EntryCard
              key={i.c.id}
              c={i.c}
              canVote={canVote}
              isAdmin={isAdmin}
              connected={isConnected}
              onVote={onVote}
              onReply={onReply}
              onReport={onReport}
              onAdmin={onAdmin}
            />
          )
      )}
      {items.length > shown && (
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => setShown((n) => n + PAGE)}
        >
          Show more
        </button>
      )}
      {held.map((h) => (
        <div
          key={h.id}
          className="mb-4 rounded-2xl border border-dashed border-white/10 bg-panel-deep px-[18px] py-4 opacity-85"
        >
          <div className="mb-2.5 flex flex-wrap items-center gap-2.5">
            <MessageSquare className="size-[15px] text-muted" />
            <QaChip>waiting for review</QaChip>
          </div>
          <div className="mb-2 text-[15px] leading-[1.55] text-[#dce5ef] [overflow-wrap:anywhere]">
            {h.body}
          </div>
          <p className="m-0 small dim">
            Thanks. Your {h.parentId ? "reply" : "comment"}{" "}
            is waiting for review and is only visible to you.
          </p>
        </div>
      ))}
      {open && feedback && (
        <p className="text-muted">Only people with the password can see this feedback.</p>
      )}
      {open && (
        <Composer
          onPost={onPost}
          onReview={reviews.enabled && !feedback ? reviews.post : undefined}
        />
      )}
    </section>
  );
}
