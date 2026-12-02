import { expect, it, vi } from "vitest";
import { runLockIn } from "./lock-in-work";
import { lockInAsync } from "../../shared/vote/lock-in";
import { liveInputsJson } from "../../shared/vote/live-inputs";
import { inputs } from "../../scripts/threat-formula/fixtures";

vi.mock("../../shared/vote/lock-in", async (real) => ({
  ...(await real<typeof import("../../shared/vote/lock-in")>()),
  lockInAsync: vi.fn(),
}));
const FIGURES = liveInputsJson(inputs([30n], [40n], [[1]], 200n), 0);

it("keeps certified tier amounts exact, including zero", async () => {
  for (const usd of [0n, 1_380_000_000n]) {
    vi.mocked(lockInAsync).mockResolvedValue({ kind: "tier", usd });
    expect(await runLockIn(FIGURES, 0)).toEqual({ kind: "tier", usd: Number(usd / 1_000_000n) });
  }
});

it("rounds only direct full coverage up to whole dollars", async () => {
  vi.mocked(lockInAsync).mockResolvedValue({ kind: "covered", usd: 20_000_001n });
  expect(await runLockIn(FIGURES, 0)).toEqual({ kind: "covered", usd: 21 });
  vi.mocked(lockInAsync).mockResolvedValue({ kind: "tier", usd: 20_000_001n });
  expect(await runLockIn(FIGURES, 0)).toBeUndefined();
});

it("never exposes a certificate whose amount loses precision in the UI", async () => {
  for (const kind of ["tier", "covered"] as const) {
    vi.mocked(lockInAsync).mockResolvedValue({ kind, usd: 9_007_199_254_740_992_000_000n });
    expect(await runLockIn(FIGURES, 0)).toBeUndefined();
  }
});
