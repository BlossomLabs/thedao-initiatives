/**
 * A shared password, or any of several, in front of a raise until an admin approves it.
 *
 * Without it the API says only that something private is there (401, `code: "private"`):
 * no title, no id. With it the browser gets a stateless HMAC cookie for that one raise,
 * as the site-wide lock does (sitelock.ts). Each record of passwords has a random signing
 * key of its own, so saving them again ends all access. The record is an admin secret:
 * in no JSON shape, no backup and not on the row. None set means the team and the
 * proposer only.
 */
import { decodeHex, encodeHex } from "@std/encoding";
import type { Deps } from "../middleware/context.ts";
import type { Initiative, Session } from "../db/types.ts";
import {
  cleanPassword,
  PASSWORD_MAX,
  PASSWORDS_MAX,
  passwordsError,
  splitPasswords,
} from "../../shared/preview-passwords.ts";
import { K } from "../db/keys.ts";
import { batchedCounter, dropCounter } from "../db/ratelimit.ts";
import { UNLOCK_TRIES_PER_HOUR, UNLOCK_TRIES_PER_HOUR_PER_IP } from "../config.ts";
import { HttpError } from "./errors.ts";
import { randomHex } from "./ids.ts";
import { cookieAttrs, isSecureRequest, readCookie } from "./session-cookie.ts";
import { same } from "./sitelock.ts";

/** One as typed, before it is cleaned: an accent can be a character of its own, or come with spaces. */
const TYPED_MAX = 4 * PASSWORD_MAX;
const ROUNDS = 600_000;
const COOKIE_MAX_AGE = 30 * 86400;
const HOUR = 3600;

/** A raise is private until it has been approved once: archiving a pending one doesn't
 * publish it. */
export const isPrivate = (r: Pick<Initiative, "type" | "status" | "approvedAt">): boolean =>
  r.type === "raise" &&
  (r.status === "pending" || (r.status === "archived" && !r.approvedAt));

interface PreviewPasswords {
  /** Hex, like the hashes and the key. One for all, so a try is hashed once. */
  salt: string;
  hashes?: string[];
  /** In place of `hashes` on a record from when there could only be one. */
  hash?: string;
  rounds: number;
  /** Signs the cookies of these passwords. */
  key: string;
  at: number;
}

const enc = new TextEncoder();

async function derive(password: string, salt: string, rounds: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  return encodeHex(
    await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt: decodeHex(salt), iterations: rounds },
      key,
      256,
    ),
  );
}

/** What an attempt is checked against while no password is set: the same work, never right. */
const NONE: Pick<PreviewPasswords, "salt" | "hashes" | "hash" | "rounds"> = {
  salt: "00".repeat(16),
  hashes: ["00".repeat(32)],
  rounds: ROUNDS,
};

export function previewLock(deps: Pick<Deps, "db" | "now">) {
  const { kv } = deps.db;
  const now = () => Math.floor(deps.now());
  const recordKey = (id: string) => K.secret(`preview_password:${id}`);
  const record = async (id: string) => (await kv.get<PreviewPasswords>(recordKey(id))).value;
  const cookieName = (req: Request, id: string) =>
    `${isSecureRequest(req) ? "__Host-" : ""}preview_${id}`;

  const signingKey = (r: PreviewPasswords) =>
    crypto.subtle.importKey("raw", decodeHex(r.key), { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
      "verify",
    ]);
  const message = (req: Request, id: string, payload: string) =>
    enc.encode(JSON.stringify(["preview", id, new URL(req.url).origin, payload]));

  /** Set or replace the passwords, a | between them; everyone who had an old one is out. */
  async function set(id: string, text: string): Promise<void> {
    const passwords = text.length > PASSWORDS_MAX * TYPED_MAX ? [] : splitPasswords(text);
    const error = passwordsError(passwords);
    if (error) throw new HttpError(400, error);
    const salt = randomHex(16);
    await kv.set(
      recordKey(id),
      {
        salt,
        hashes: await Promise.all(passwords.map((p) => derive(p, salt, ROUNDS))),
        rounds: ROUNDS,
        key: randomHex(32),
        at: now(),
      } satisfies PreviewPasswords,
    );
  }

  async function status(id: string): Promise<{ set: boolean; setAt: number | null }> {
    const r = await record(id);
    return { set: r !== null, setAt: r?.at ?? null };
  }

  /** The `Set-Cookie` value for a right password, else null: the same work and the same
   * answer whether it is wrong or none is set. Count the try first (`unlockTries`). */
  async function unlock(req: Request, id: string, password: string): Promise<string | null> {
    // Longer than any password can be: wrong, before any work on it.
    if (password.length > TYPED_MAX) return null;
    const r = await record(id);
    const { salt, hashes, hash, rounds } = r ?? NONE;
    const tried = await derive(cleanPassword(password), salt, rounds);
    const right = (hashes ?? [hash ?? ""]).filter((h) => same(tried, h)).length > 0;
    if (!r || !right) return null;
    const payload = `v1.${now() + COOKIE_MAX_AGE}`;
    const signature = encodeHex(
      await crypto.subtle.sign("HMAC", await signingKey(r), message(req, id, payload)),
    );
    return `${cookieName(req, id)}=${payload}.${signature}; ${cookieAttrs(req, COOKIE_MAX_AGE)}`;
  }

  async function hasCookie(req: Request, id: string): Promise<boolean> {
    const match = /^(v1\.(\d{10}))\.([a-f0-9]{64})$/.exec(
      readCookie(req.headers.get("cookie"), cookieName(req, id)),
    );
    if (!match) return false;
    const expires = Number(match[2]);
    if (expires <= now() || expires > now() + COOKIE_MAX_AGE) return false;
    const r = await record(id);
    return r !== null && await crypto.subtle.verify(
      "HMAC",
      await signingKey(r),
      decodeHex(match[3]),
      message(req, id, match[1]),
    );
  }

  /** Everything that isn't private; else for admins, its proposer and whoever has the cookie. */
  async function canRead(req: Request, r: Initiative, user: Session | null): Promise<boolean> {
    if (!isPrivate(r) || user?.isAdmin) return true;
    if (user && r.proposer && r.proposer.toLowerCase() === user.address.toLowerCase()) return true;
    return await hasCookie(req, r.id);
  }

  async function assertCanRead(req: Request, r: Initiative, user: Session | null): Promise<void> {
    if (!(await canRead(req, r, user))) {
      throw new HttpError(401, "This proposal is private.", { code: "private" });
    }
  }

  return { set, status, unlock, canRead, assertCanRead };
}

/**
 * The limits on guessing, counted before the password is hashed so that tries sent at once
 * can't pass them together. 429 past one; else a function that gives the try back, for a
 * right password. They hold under every RATE_LIMIT_MODE. The IP's comes first: an address
 * past its own uses up none of the raise's.
 */
export function unlockTries({ db, now }: Pick<Deps, "db" | "now">) {
  const bump = batchedCounter(db.kv);
  return async (ip: string, id: string): Promise<() => Promise<void>> => {
    const start = Math.floor(now() / HOUR) * HOUR;
    const limits = [
      [K.rl("unlock:" + ip, start), UNLOCK_TRIES_PER_HOUR_PER_IP],
      [K.rl("unlock-raise:" + id, start), UNLOCK_TRIES_PER_HOUR],
    ] as const;
    for (const [key, max] of limits) {
      if (await bump(key, (HOUR + 5) * 1000) > max) {
        throw new HttpError(429, "Too many tries. Try again in an hour.");
      }
    }
    return async () => {
      await Promise.all(limits.map(([key]) => dropCounter(db.kv, key, (HOUR + 5) * 1000)));
    };
  };
}
