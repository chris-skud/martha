// Single-user auth: one ADMIN_PASSWORD secret. Logging in sets an HttpOnly cookie
// holding "<expiry>.<HMAC(expiry)>", keyed by the password, so changing the password
// signs everyone out. No user table, nothing to leak.

export const COOKIE = "martha_session";
const MAX_AGE_S = 60 * 60 * 24 * 90;

const enc = new TextEncoder();

async function hmac(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
  return btoa(String.fromCharCode(...sig)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Length-independent comparison via HMAC of both sides. */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const k = "martha-compare";
  const [x, y] = await Promise.all([hmac(k, a), hmac(k, b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0 && x.length === y.length;
}

export async function makeSession(secret: string): Promise<{ value: string; maxAge: number }> {
  const exp = String(Math.floor(Date.now() / 1000) + MAX_AGE_S);
  return { value: `${exp}.${await hmac(secret, exp)}`, maxAge: MAX_AGE_S };
}

export async function verifySession(secret: string | undefined, value: string | undefined): Promise<boolean> {
  if (!secret || !value) return false;
  const [exp, sig] = value.split(".");
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  return safeEqual(sig, await hmac(secret, exp));
}
