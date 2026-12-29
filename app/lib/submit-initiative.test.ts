import { expect, it, vi } from "vitest";
import { emptyDraft } from "~/components/initiative-form/useDraft";
import { submitInitiative } from "./submit-initiative";

it("sends a raise as its content file's text, on the route of every submission", async () => {
  const send = vi.fn().mockResolvedValue({ slug: "new-lamps", status: "pending", warnings: [] });
  const draft = { ...emptyDraft(), asRaise: true };
  draft.page.title = "New lamps";
  const res = await submitInitiative(draft, { send: send as never });
  expect(res.slug).toBe("new-lamps");
  expect(send).toHaveBeenCalledExactlyOnceWith("/api/initiatives", {
    json: { type: "raise", text: expect.stringMatching(/title: New lamps\n[^]*type: raise/) },
  });
});
