/** Where an initiative's page lives: at the root when it has its own address, else under
 * /initiative/. */

/** Root names an initiative can't take: the site's own pages, routes and files, then names
 * that would mislead, or that a later page may want. A test keeps the first part complete. */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  // Pages (app/routes.ts).
  "admin",
  "donation-terms",
  "initiative",
  "mine",
  "rfp",
  "sessions",
  "submit",
  "vote",
  "vote-test",
  "withdrawals",
  // The server's routes, and the build's and public/'s files and folders.
  "api",
  "assets",
  "avatars",
  "dao-logo",
  "farcaster-icon",
  "favicon",
  "favicon-16x16",
  "favicon-32x32",
  "favicon-192x192",
  "favicon-512x512",
  "github-icon",
  "healthz",
  "index",
  "llms",
  "llms-full",
  "og-image",
  "paragraph-icon",
  "robots",
  "video",
  "wallets",
  "x-icon",
  // Misleading, or likely later.
  "about",
  "airdrop",
  "blog",
  "claim",
  "donate",
  "grant",
  "grants",
  "help",
  "initiatives",
  "login",
  "raise",
  "raises",
  "rfps",
  "security",
  "sitemap",
  "status",
  "support",
  "terms",
  "wallet",
]);

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Why an initiative can't have this name as its own address, or null. */
export function slugError(slug: string): string | null {
  if (!SLUG.test(slug)) return "use small letters, digits and single hyphens";
  if (slug.length < 3 || slug.length > 40) return "use 3 to 40 characters";
  if (RESERVED_SLUGS.has(slug)) return `"${slug}" is reserved by the site`;
  return null;
}

/** The path of its page. */
export function initiativePath(r: { slug: string; rootPath?: boolean }): string {
  return r.rootPath ? `/${r.slug}` : `/initiative/${r.slug}`;
}
