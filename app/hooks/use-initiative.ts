import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { api } from "~/lib/api";
import type { Board, InitiativePage } from "~/lib/api-types";
import { sessionKey, useSession } from "~/context/session";
import { boardKey } from "./use-board";
import { cachedFunding } from "~/lib/cached-funding";
import { closePrivate, isPrivateError, publicRead } from "~/lib/private-read";

export const initiativeKey = (slug: string) => ["initiative", slug] as const;
/** As the board: the server reads the balances and donations every two minutes, and a
 * donation made on the page refreshes it at once. */
export const PAGE_POLL_MS = 30_000;

const fetchPage = (slug: string, qc: QueryClient, signal: AbortSignal, who: string | null) =>
  publicRead(!who, (as) =>
    cachedFunding<InitiativePage>(
      qc,
      [...initiativeKey(slug), who],
      `/api/initiatives/${encodeURIComponent(slug)}`,
      (p) =>
        p.refreshDue === true || p.summary.refreshDue === true || p.ledger?.refreshDue === true,
      signal,
      as,
    )).catch((e) => {
      if (!signal.aborted && isPrivateError(e)) {
        closePrivate(qc, slug, [...initiativeKey(slug), who]);
      }
      throw e;
    });

/** The board card holds the identity, the pitch and the funding numbers:
 * enough to paint the head of the page at once. The text and the page facts
 * arrive with the page; until then they are empty and the route shows
 * skeletons in their place (`isPlaceholderData`). */
function fromBoard(board: Board | undefined, slug: string): InitiativePage | undefined {
  const card = board?.cards.find((c) => c.initiative.slug === slug);
  if (!card) return undefined;
  const page: InitiativePage = {
    initiative: {
      ...card.initiative,
      details: "",
      discourseUrl: "",
      paidOutUsd: 0,
      proposer: "",
      durationMonths: null,
      recipientTeam: "",
      recipientUrl: "",
      topup: false,
      milestoneReviewer: "",
      videos: card.initiative.videos ?? [],
      videoThumbnail: card.initiative.videoThumbnail ?? "",
      sections: {},
      milestones: [],
      links: [],
      structured: true,
      revision: 0,
    },
    summary: card.summary,
    pct: card.pct,
    funded: card.funded,
    donationsEnabled: card.donationsEnabled,
    returning: card.returning,
    revisions: [],
    pledges: [],
    donations: [],
    ledger: null,
  };
  partial.add(page);
  return page;
}

/** The pages made from a board card: only these lack the text and the facts. */
const partial = new WeakSet<InitiativePage>();

export function useInitiative(slug: string) {
  const qc = useQueryClient();
  const who = sessionKey(useSession().session);
  const query = useQuery<InitiativePage>({
    queryKey: [...initiativeKey(slug), who],
    queryFn: ({ signal }) => fetchPage(slug, qc, signal, who),
    retry: false,
    // Poll the saved snapshot while visible; RPC runs only when the shared
    // server cache is stale. Fresh numbers animate without replacing the page.
    // A different visitor may own the refresh. Read KV more often until its
    // result arrives; these snapshot polls never duplicate the upstream work.
    // Behind its password there is nothing to poll.
    refetchInterval: (q) =>
      isPrivateError(q.state.error) ? false : q.state.data?.ledger?.updating ? 2_000 : PAGE_POLL_MS,
    // Signed in, the public page read before (a sign-in on this page) stands in whole
    // until the viewer's own arrives; else the board card's head of the page.
    placeholderData: () =>
      (who ? qc.getQueryData<InitiativePage>([...initiativeKey(slug), null]) : undefined) ??
        fromBoard(qc.getQueryData<Board>(boardKey), slug),
  });
  // The password gate stays while the page behind it is read again (a tab returned to, the
  // right password): React Query clears a query's error as soon as it has no data and reads.
  const denied = isPrivateError(query.error);
  const reading = query.fetchStatus !== "idle" && (!query.data || query.isPlaceholderData);
  const [closed, setClosed] = useState("");
  const page = JSON.stringify([slug, who]);
  if (denied && closed !== page) setClosed(page);
  if (!denied && !reading && closed) setClosed("");
  return {
    ...query,
    /** A private raise, and this browser hasn't given its password. */
    locked: denied || (reading && closed === page),
    /** The page on screen is the board card's: the text and the facts are still missing. */
    isPlaceholderData: Boolean(query.data && partial.has(query.data)),
    isUpdatingLedger: Boolean(
      query.data?.ledger?.updating ||
        (query.isFetching && query.data?.ledger?.refreshDue),
    ),
  };
}

/** Warm the initiative query on hover/focus so the click lands on cached data. */
export function usePrefetchInitiative(slug: string) {
  const qc = useQueryClient();
  const who = sessionKey(useSession().session);
  return useCallback(() => {
    void qc.prefetchQuery({
      queryKey: [...initiativeKey(slug), who],
      // Hover only warms the saved snapshot, without triggering RPC work.
      queryFn: ({ signal }) =>
        api<InitiativePage>(`/api/initiatives/${encodeURIComponent(slug)}`, {
          signal,
          anonymous: !who,
        }),
      staleTime: 30_000,
    });
  }, [qc, slug, who]);
}
