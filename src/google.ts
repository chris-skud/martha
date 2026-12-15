// "Sign in with Google" using OpenID Connect's authorization-code flow with PKCE.
// We only ask for openid/email/profile, which Google doesn't require app review for.
// The ID token comes straight from Google's token endpoint over TLS, authenticated with
// our client secret, so (per OIDC Core 3.1.3.7) its claims are checked rather than its signature.

import type { GoogleProfile } from "./db.ts";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

export function authorizeUrl(opts: { clientId: string; redirectUri: string; state: string; nonce: string; challenge: string }) {
  const u = new URL(AUTH_URL);
  u.search = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state: opts.state,
    nonce: opts.nonce,
    code_challenge: opts.challenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  }).toString();
  return u.toString();
}

function decodeJwtPayload(jwt: string): any {
  const part = jwt.split(".")[1];
  if (!part) throw new Error("Malformed ID token");
  const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
}

/** Validate ID token claims. Exported for tests. */
export function profileFromClaims(claims: any, clientId: string, nonce: string): GoogleProfile {
  if (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") throw new Error("Wrong token issuer");
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(clientId)) throw new Error("Token was issued for a different app");
  if (!(Number(claims.exp) > Date.now() / 1000)) throw new Error("Token has expired");
  if (claims.nonce !== nonce) throw new Error("Sign-in request didn't match; please try again");
  if (!claims.sub || !claims.email) throw new Error("Google didn't share an email address");
  if (claims.email_verified !== true && claims.email_verified !== "true") throw new Error("That Google account's email isn't verified");
  return {
    sub: String(claims.sub),
    email: String(claims.email).toLowerCase(),
    name: claims.name ? String(claims.name) : undefined,
    picture: claims.picture ? String(claims.picture) : undefined,
  };
}

export async function exchangeCode(opts: {
  code: string; clientId: string; clientSecret: string; redirectUri: string; verifier: string; nonce: string;
}): Promise<GoogleProfile> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: opts.code,
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      redirect_uri: opts.redirectUri,
      grant_type: "authorization_code",
      code_verifier: opts.verifier,
    }),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data.id_token) throw new Error(`Google sign-in failed (${data.error_description || data.error || res.status})`);
  return profileFromClaims(decodeJwtPayload(data.id_token), opts.clientId, opts.nonce);
}
