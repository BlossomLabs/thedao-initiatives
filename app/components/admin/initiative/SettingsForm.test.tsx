import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { AdminInitiative } from "~/lib/api-types";
import { emptyMilestone } from "@shared/draft/mod";
import SettingsForm from "./SettingsForm";

const adminApi = vi.hoisted(() => vi.fn());
vi.mock("~/hooks/use-admin-api", () => ({ useAdminApi: () => adminApi }));

const grant = {
  id: "rfp23",
  slug: "valos",
  type: "grant",
  proposer: "",
  sortRank: null,
  paidOutUsd: 0,
  affiliations: ["SEAL"],
} as unknown as AdminInitiative;

it("on the ballot the affiliations are set on the round (#149)", () => {
  render(<SettingsForm r={grant} run={vi.fn()} onBallot />);
  expect(document.getElementById("s-affiliations")).toBeDisabled();
  expect(screen.getByText("On the ballot: a round admin changes this on the round."))
    .toBeInTheDocument();
});

it("off the ballot the affiliations can change", () => {
  render(<SettingsForm r={grant} run={vi.fn()} />);
  expect(document.getElementById("s-affiliations")).not.toBeDisabled();
});

it("an affiliations draft from before the ballot is never sent with another setting", () => {
  adminApi.mockResolvedValue({});
  const run = vi.fn((fn: () => Promise<unknown>) => Promise.resolve(fn()));
  const { rerender } = render(<SettingsForm r={grant} run={run as never} />);
  fireEvent.change(document.getElementById("s-affiliations")!, { target: { value: "SEAL, Foo" } });
  rerender(<SettingsForm r={grant} run={run as never} onBallot />);
  fireEvent.change(document.getElementById("s-paid")!, { target: { value: "500" } });
  fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
  expect(adminApi).toHaveBeenCalledWith("/api/admin/initiatives/rfp23", {
    method: "PATCH",
    json: { paidOutUsd: "500" },
  });
});

it("the videos are edited as lines, and sent only when they change", () => {
  adminApi.mockReset().mockResolvedValue({});
  const run = vi.fn((fn: () => Promise<unknown>) => Promise.resolve(fn()));
  const cid = "bafybeia4e22smdnjxaspzd2i6ef6p4dv5yx7eq6i6yz6b2fkibyloj3pee";
  render(
    <SettingsForm
      r={{ ...grant, videos: [{ label: "1080p WEBM", cid }] }}
      run={run as never}
    />,
  );
  const field = document.getElementById("s-videos")!;
  expect(field).toHaveValue(`- 1080p WEBM ${cid}`);
  expect(screen.getByRole("button", { name: "Save settings" })).toBeDisabled();
  fireEvent.change(field, { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
  expect(adminApi).toHaveBeenCalledWith("/api/admin/initiatives/rfp23", {
    method: "PATCH",
    json: { videos: "" },
  });
});

/** An approved grant with two milestones, its settings on screen. */
function withMilestones(over: Partial<AdminInitiative> = {}) {
  adminApi.mockReset().mockResolvedValue({});
  const run = vi.fn((fn: () => Promise<unknown>) => Promise.resolve(fn()));
  const milestones = ["Spec", "Audit"].map((name) => ({ ...emptyMilestone(), name }));
  render(
    <SettingsForm
      r={{ ...grant, status: "approved", topup: false, milestones, ...over }}
      run={run as never}
    />,
  );
  return document.getElementById("s-completed");
}
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save settings" }));

it("completed milestones are ticked in a box with a line for each", () => {
  const field = withMilestones()!;
  expect(field).toHaveValue("- [ ] Spec\n- [ ] Audit");
  const value = "- [x] Spec | https://example.org/launch\n- [ ] Audit";
  fireEvent.change(field, { target: { value } });
  save();
  expect(adminApi).toHaveBeenCalledWith("/api/admin/initiatives/rfp23", {
    method: "PATCH",
    json: { completed: value },
  });
});

it("a mark that lost its milestone is listed last, and never holds up another setting", () => {
  const field = withMilestones({ completed: [{ name: "Old name", link: "" }] });
  expect(field).toHaveValue("- [ ] Spec\n- [ ] Audit\n- [x] Old name");
  fireEvent.change(document.getElementById("s-paid")!, { target: { value: "500" } });
  save();
  expect(adminApi).toHaveBeenCalledWith("/api/admin/initiatives/rfp23", {
    method: "PATCH",
    json: { paidOutUsd: "500" },
  });
});

it.each([{ status: "pending" as const }, { milestones: [] }])(
  "no milestones box with %o",
  (over) => {
    expect(withMilestones(over)).toBeNull();
  },
);

it("a save that changes nothing stored puts the box back as the site writes it", async () => {
  const milestones = [{ ...emptyMilestone(), name: "Spec" }];
  const completed = [{ name: "Spec", link: "" }];
  const field = withMilestones({ milestones, completed })!;
  adminApi.mockResolvedValue({
    initiative: { ...grant, status: "approved", topup: false, milestones, completed },
  });
  fireEvent.change(field, { target: { value: "[X] Spec" } });
  save();
  await waitFor(() => expect(field).toHaveValue("- [x] Spec"));
  expect(screen.getByRole("button", { name: "Save settings" })).toBeDisabled();
});

it("what is typed while a save runs stays", async () => {
  const field = withMilestones()!;
  let answer = (_: unknown) => {};
  adminApi.mockReturnValue(new Promise((r) => answer = r));
  fireEvent.change(field, { target: { value: "[ ] Spec" } });
  save();
  fireEvent.change(field, { target: { value: "- [x] Spec" } });
  answer({ initiative: { ...grant, milestones: [], completed: [] } });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Save settings" })).not.toBeDisabled()
  );
  expect(field).toHaveValue("- [x] Spec");
});
