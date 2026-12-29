/** The passwords in front of a raise that isn't approved yet: one, or several with a | between
 * them, each of which works. Read the same way by the admin's card and the server. */

export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 200;
export const PASSWORDS_MAX = 20;

/** The same typed password on any keyboard, without the space a paste brings along. */
export const cleanPassword = (password: string): string => password.normalize("NFKC").trim();

/** What is typed as a list: without empty ones and repeats. */
export const splitPasswords = (text: string): string[] => [
  ...new Set(cleanPassword(text).split("|").map((p) => p.trim()).filter(Boolean)),
];

/** Why the list can't be saved, or null. */
export function passwordsError(list: readonly string[]): string | null {
  if (!list.length || list.some((p) => p.length < PASSWORD_MIN || p.length > PASSWORD_MAX)) {
    return `Each password must be ${PASSWORD_MIN} to ${PASSWORD_MAX} characters.`;
  }
  return list.length > PASSWORDS_MAX ? `At most ${PASSWORDS_MAX} passwords.` : null;
}
