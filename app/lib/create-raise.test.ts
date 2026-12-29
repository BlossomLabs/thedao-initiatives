import { expect, it, vi } from "vitest";
import { emptyDraft } from "~/components/initiative-form/useDraft";
import { createRaise } from "./create-raise";

const draft = { ...emptyDraft(), asRaise: true };
draft.page.title = "Lamps & ladders!";

const server = (answers: unknown[]) => {
  const api = vi.fn((_path: string, _opts: unknown) => Promise.resolve(answers.shift()));
  return { api, call: () => createRaise(draft, api as never) };
};

it("adds a raise as its content file and gives its address", async () => {
  const { api, call } = server([
    { error: null, existing: null },
    { errors: [] },
    { error: null, existing: { slug: "lamps-ladders" } },
  ]);
  expect(await call()).toBe("lamps-ladders");
  expect(api.mock.calls[1]).toEqual(["/api/admin/sync-content", {
    json: { files: [{ name: "lamps-ladders.md", text: expect.stringContaining("type: raise") }] },
  }]);
});

it("never changes an initiative that has the name", async () => {
  const { api, call } = server([{ error: null, existing: { title: "Old lamps", slug: "x" } }]);
  await expect(call()).rejects.toThrow("Old lamps");
  expect(api).toHaveBeenCalledTimes(1);
});
