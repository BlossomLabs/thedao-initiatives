import { useEffect, useState } from "react";
import { raiseState } from "@shared/raise";
import { voteNow } from "~/components/vote/When";
import type { PageRaise } from "~/lib/api-types";

/** Look at the clock at least this often: a timer stands still while the computer sleeps. */
const MAX_WAIT_MS = 30_000;

/** A raise as the server said, except that it closes on time on a page left open. */
export function useLiveRaise(raise: PageRaise, totalUsd: number): PageRaise {
  const [, wake] = useState(0);
  const now = voteNow() / 1000;
  const due = now >= raise.closesAt;
  useEffect(() => {
    if (due) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = () => {
      const left = raise.closesAt * 1000 - voteNow();
      if (left <= 0) return wake((n) => n + 1);
      timer = setTimeout(wait, Math.min(left, MAX_WAIT_MS));
    };
    wait();
    return () => clearTimeout(timer);
  }, [raise.closesAt, due]);
  return due && !raise.final ? { ...raise, state: raiseState(raise, totalUsd, now) } : raise;
}
