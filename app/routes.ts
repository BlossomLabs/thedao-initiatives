import { index, route, type RouteConfig } from "@react-router/dev/routes";

export default [
  index("routes/board.tsx"),
  route("initiative/:slug", "routes/initiative.tsx"),
  route("initiative/:slug/edit", "routes/initiative.edit.tsx"),
  route("rfp/:slug", "routes/rfp-redirect.tsx"),
  route("submit", "routes/submit.tsx"),
  route("submit/thanks", "routes/submitted.tsx"),
  route("mine", "routes/mine.tsx"),
  route("withdrawals", "routes/withdrawals.tsx"),
  route("sessions", "routes/sessions.tsx"),
  // Each ballot has two pages: the one that counts (its path), and the editor (/edit).
  // One route each, so going between them keeps the page (and an example's send).
  route("vote/ballot/edit?", "routes/vote.ballot.tsx"),
  route("vote-test/ballot/edit?", "routes/vote.ballot.tsx", { id: "test-ballot" }),
  route("vote-test", "routes/vote.tsx", { id: "test-vote" }),
  route("vote-test/mock/:id/edit?", "routes/vote.mock.tsx"),
  // Examples of the vote results at three moments of the vote.
  route("vote-test/results/:id", "routes/vote.results.tsx"),
  // Every animation of the vote on one page, each played by a button.
  route("vote-test/effects", "routes/vote.effects.tsx"),
  route("vote", "routes/vote.tsx"),
  route("donation-terms", "routes/terms.tsx"),
  route("donation-terms/v/:id", "routes/terms.version.tsx"),
  route("admin", "routes/admin.tsx", [
    index("routes/admin.dashboard.tsx"),
    route("initiatives/:slug", "routes/admin.initiative.tsx"),
    route("leads", "routes/admin.leads.tsx"),
    route("withdrawals", "routes/admin.withdrawals.tsx", { id: "admin-withdrawals" }),
    route("maintenance", "routes/admin.maintenance.tsx"),
    route("vote", "routes/admin.vote.tsx"),
    route("vote-test", "routes/admin.vote.tsx", { id: "admin-test-vote" }),
  ]),
  // Last: an initiative with an address of its own (shared/initiative-path.ts).
  route(":slug", "routes/initiative.tsx", { id: "root-initiative" }),
] satisfies RouteConfig;
