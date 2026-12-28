import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { ApiError, ApiOptions } from "./api";
import type { InitiativePage } from "./api-types";

/** A raise behind its password (api/lib/preview-lock.ts), and this browser hasn't given it. */
export const isPrivateError = (e: unknown): boolean => {
  const { status, body } = (e ?? {}) as Partial<ApiError>;
  return status === 401 && (body as { code?: unknown } | null | undefined)?.code === "private";
};

/** How a read is sent; spread into its `api()` options. */
export type ReadAs = Pick<ApiOptions, "anonymous" | "ignoreSession">;

/** A signed-out read goes without cookies, unless the page is private: what opens that is a
 * cookie, so the read is sent again with them, and without any session among them. */
export const publicRead = <T>(anonymous: boolean, read: (as: ReadAs) => Promise<T>): Promise<T> =>
  read({ anonymous }).catch((e) => {
    if (anonymous && isPrivateError(e)) return read({ ignoreSession: true });
    throw e;
  });

/** The password changed, or its cookie ran out: erase what this tab read of the raise. A
 * failed background read normally keeps the old data. `key` is the page's own query, which
 * is running and so is emptied instead of removed. */
export function closePrivate(qc: QueryClient, slug: string, key: QueryKey) {
  const pages = { queryKey: ["initiative", slug] };
  const ids = new Set(
    qc.getQueriesData<InitiativePage>(pages).flatMap(([, page]) =>
      page ? [page.initiative.id] : []
    ),
  );
  const own = qc.getQueryCache().find({ queryKey: key, exact: true });
  const rest = {
    predicate: (q: { queryKey: QueryKey }) => {
      if (q === own) return false;
      const [root, second, third] = q.queryKey;
      return ["initiative", "revision", "comments", "comment-experts"].includes(String(root))
        ? second === slug
        // reviewsKey (hooks/use-admin-ratings.ts)
        : root === "admin" && second === "nft-reviews-v1" && ids.has(String(third));
    },
  };
  void qc.cancelQueries(rest);
  qc.removeQueries(rest);
  own?.setState({ data: undefined, dataUpdatedAt: 0 });
}
