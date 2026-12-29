import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import type { ContentCheck } from "~/lib/api-types";
import UploadInitiative from "./UploadInitiative";

vi.mock("~/context/session", () => ({ useSession: () => ({ signIn: vi.fn() }) }));
const api = vi.fn();
vi.mock("~/lib/api", async (orig) => ({
  ...(await orig<typeof import("~/lib/api")>()),
  api: (...args: unknown[]) => api(...args),
}));

const FRESH: ContentCheck = {
  error: null,
  title: "Lamps for the harbour",
  type: "raise",
  status: "pending",
  existing: null,
  kept: false,
  words: [],
  missingLogos: ["lamp-js.png", "wick.png"],
  editedOnSite: false,
};
const EXISTING = { slug: "lamps", title: "Lamps for the harbour", status: "pending" } as const;
let check: ContentCheck;
let errors: string[];
let calls: string[];
beforeEach(() => {
  check = FRESH;
  errors = [];
  calls = [];
  api.mockReset().mockImplementation((path: string, o: { form?: FormData }) => {
    calls.push(o.form ? `${path} ${o.form.get("name")}` : path);
    if (path === "/api/admin/check-content") return Promise.resolve(check);
    if (path === "/api/admin/logos") return Promise.resolve({});
    check = { ...check, existing: check.existing ?? EXISTING };
    return Promise.resolve({ created: 1, updated: 0, errors });
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <UploadInitiative />
      </MemoryRouter>
    </QueryClientProvider>,
  );
});

const md = (name = "lamps.md") => new File(["---\ntitle: Lamps\n---\n"], name);
const png = (name: string, bytes = 4) => new File([new Uint8Array(bytes)], name);
const choose = (...files: File[]) =>
  fireEvent.change(document.querySelector("#initiative-files")!, { target: { files } });
const button = () => screen.getByRole("button", { name: /^Upload$|live page/ });

it("says what a new file will do, sends the logos first, and links to it", async () => {
  expect(button()).toBeDisabled();
  choose(md(), png("Lamp-js.PNG"));
  expect(await screen.findByText("A new Raise. It waits for approval, hidden from the public."))
    .toBeInTheDocument();
  // Only the one not chosen.
  expect(screen.getByText(/^No logo yet: wick\.png\./)).toBeInTheDocument();
  expect(calls).toEqual(["/api/admin/check-content"]);
  fireEvent.click(button());
  expect(await screen.findByRole("link", { name: "Open it in Admin" })).toHaveAttribute(
    "href",
    "/admin/initiatives/lamps",
  );
  expect(calls.slice(1)).toEqual([
    "/api/admin/logos lamp-js.png",
    "/api/admin/sync-content",
    "/api/admin/check-content",
  ]);
  expect(button()).toBeDisabled();
});

it("a file of an initiative on the site: the button says the live page changes", async () => {
  check = { ...FRESH, existing: { ...EXISTING, status: "approved" }, kept: true, words: ["held"] };
  choose(md());
  expect(await screen.findByRole("button", { name: "Change the live page" })).toBeEnabled();
  expect(screen.getByText(/its page changes as soon as you upload/)).toBeInTheDocument();
  expect(screen.getByText(/It is on the ballot/)).toBeInTheDocument();
  expect(screen.getByText("Words the site avoids for a raise: held.")).toBeInTheDocument();
});

it("a file the site can't read is not uploaded, and says why", async () => {
  check = { ...FRESH, error: "closes: not a date" };
  choose(md());
  expect(await screen.findByRole("alert")).toHaveTextContent("closes: not a date");
  expect(button()).toBeDisabled();
});

it("refuses two texts, other files and big logos before sending anything", async () => {
  for (
    const [files, says] of [
      [[md("a.md"), md("b.md")], /one \.md file/],
      [[png("notes.pdf")], /notes\.pdf/],
      [[png("big.png", 1024 * 1024 + 1)], /under 1 MB/],
    ] as const
  ) {
    choose(...files);
    expect(await screen.findByRole("alert")).toHaveTextContent(says);
  }
  expect(api).not.toHaveBeenCalled();
});

it("an upload the server refuses, or a logo that fails, keeps the files to try again", async () => {
  choose(md(), png("wick.png"));
  await screen.findByText(/A new Raise/);
  errors = ["lamps.md: slug already exists"];
  fireEvent.click(button());
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Nothing was changed. lamps.md: slug already exists",
  );
  await waitFor(() => expect(button()).toBeEnabled());
  api.mockImplementation(() => Promise.reject(new Error("Not an image.")));
  fireEvent.click(button());
  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent(/^The logo wick\.png: .*was not uploaded/)
  );
});
