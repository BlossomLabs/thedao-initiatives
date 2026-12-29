/** A new raise from the form: added as its content file, so the site reads and keeps it exactly
 * as one that was uploaded. */
import type { Draft } from "~/components/initiative-form/types";
import { raiseFile } from "~/components/raise-form/raise-draft";
import type { useAdminApi } from "~/hooks/use-admin-api";
import type { ContentCheck, ContentSync } from "~/lib/api-types";

export async function createRaise(
  draft: Draft,
  adminApi: ReturnType<typeof useAdminApi>,
): Promise<string> {
  const slug = draft.page.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const file = { name: `${slug || "raise"}.md`, text: raiseFile(draft) };
  const check = () => adminApi<ContentCheck>("/api/admin/check-content", { json: file });
  const { existing, error } = await check();
  if (error) throw new Error(error);
  // A file of the same name would change that initiative.
  if (existing) {
    throw new Error(`"${existing.title}" already has this name. Give the raise another title.`);
  }
  const out = await adminApi<ContentSync>("/api/admin/sync-content", { json: { files: [file] } });
  if (out.errors.length) throw new Error(out.errors.join(" "));
  const made = (await check()).existing;
  if (!made) throw new Error("The raise was added, but its page wasn't found. Look in Admin.");
  return made.slug;
}
