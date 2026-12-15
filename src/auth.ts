// Sessions: an HttpOnly cookie holding "<who>.<expiry>.<HMAC(who.expiry)>".
// They slide: each visit renews the 90 days (at most once a day), so people who use
// Martha regularly stay signed in; 90 days without a visit and they sign in again.
// <who> is a users.id (Google sign-in) or "admin" (the ADMIN_PASSWORD break-glass login).
// The HMAC key is derived from ADMIN_PASSWORD, so changing that password signs everyone out.
// Every request also re-checks the users table, so disabling someone takes effect at once.

export const COOKIE = "martha_session";
export const ADMIN_ID = "admin";
export const MAX_AGE_S = 60 * 60 * 24 * 90;
/** Re-issue the cookie once it's this old, rather than on every request. */
const RENEW_AFTER_S = 60 * 60 * 24;

const enc = new TextEncoder();

export function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(msg))));
}

/** Length-independent comparison via HMAC of both sides. */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const k = "martha-compare";
  const [x, y] = await Promise.all([hmac(k, a), hmac(k, b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0 && x.length === y.length;
}

const sessionKey = (secret: string) => `martha-session:${secret}`;

export async function makeSession(secret: string, who: string): Promise<{ value: string; maxAge: number }> {
  const exp = String(Math.floor(Date.now() / 1000) + MAX_AGE_S);
  const body = `${who}.${exp}`;
  return { value: `${body}.${await hmac(sessionKey(secret), body)}`, maxAge: MAX_AGE_S };
}

/** Who the session belongs to, or null if it's missing, expired or forged. */
export async function verifySession(secret: string | undefined, value: string | undefined): Promise<string | null> {
  return (await readSession(secret, value))?.who ?? null;
}

/** Like verifySession, plus whether it's time to renew the cookie. */
export async function readSession(
  secret: string | undefined, value: string | undefined,
): Promise<{ who: string; renew: boolean } | null> {
  if (!secret || !value) return null;
  const parts = value.split(".");
  if (parts.length !== 3) return null;
  const [who, exp, sig] = parts;
  const expires = Number(exp);
  const now = Date.now() / 1000;
  if (!who || !(expires > now)) return null;
  if (!(await safeEqual(sig, await hmac(sessionKey(secret), `${who}.${exp}`)))) return null;
  return { who, renew: expires - now < MAX_AGE_S - RENEW_AFTER_S };
}

export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256b64url(s: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s))));
}

/** Sign a short-lived value (the OAuth state cookie) so it can't be tampered with. */
export async function sign(secret: string, value: string): Promise<string> {
  return `${value}.${await hmac(`martha-oauth:${secret}`, value)}`;
}
export async function unsign(secret: string, signed: string | undefined): Promise<string | null> {
  if (!signed) return null;
  const i = signed.lastIndexOf(".");
  if (i < 1) return null;
  const value = signed.slice(0, i);
  return (await safeEqual(signed.slice(i + 1), await hmac(`martha-oauth:${secret}`, value))) ? value : null;
}
