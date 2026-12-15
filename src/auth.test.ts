import { test } from "node:test";
import assert from "node:assert/strict";
import { makeSession, verifySession, readSession, sign, unsign, MAX_AGE_S } from "./auth.ts";
import { profileFromClaims } from "./google.ts";

test("sessions identify the user and resist tampering", async () => {
  const s = await makeSession("pw", "user-123");
  assert.equal(await verifySession("pw", s.value), "user-123");
  assert.equal(await verifySession("other-pw", s.value), null, "changing the password signs everyone out");
  const [, exp, sig] = s.value.split(".");
  assert.equal(await verifySession("pw", `admin.${exp}.${sig}`), null, "can't swap in another identity");
  assert.equal(await verifySession("pw", "garbage"), null);
  assert.equal(await verifySession("pw", undefined), null);
});

test("signed OAuth state", async () => {
  const v = await sign("pw", "abc123");
  assert.equal(await unsign("pw", v), "abc123");
  assert.equal(await unsign("pw", v.replace("abc", "xyz")), null);
  assert.equal(await unsign("nope", v), null);
});

test("validates Google ID token claims", () => {
  const ok = {
    iss: "https://accounts.google.com", aud: "client-1", exp: Date.now() / 1000 + 300, nonce: "n1",
    sub: "123", email: "Sue@Example.com", email_verified: true, name: "Sue",
  };
  assert.deepEqual(profileFromClaims(ok, "client-1", "n1"), { sub: "123", email: "sue@example.com", name: "Sue", picture: undefined });
  assert.throws(() => profileFromClaims({ ...ok, iss: "https://evil.example" }, "client-1", "n1"), /issuer/);
  assert.throws(() => profileFromClaims(ok, "client-2", "n1"), /different app/);
  assert.throws(() => profileFromClaims({ ...ok, exp: 1 }, "client-1", "n1"), /expired/);
  assert.throws(() => profileFromClaims(ok, "client-1", "n2"), /didn't match/);
  assert.throws(() => profileFromClaims({ ...ok, email_verified: false }, "client-1", "n1"), /verified/);
});

test("sessions slide: fresh ones aren't renewed, day-old ones are", async (t) => {
  const fresh = await makeSession("pw", "u1");
  assert.deepEqual(await readSession("pw", fresh.value), { who: "u1", renew: false });

  const realNow = Date.now;
  t.after(() => (Date.now = realNow));
  Date.now = () => realNow() + 2 * 86400_000; // two days later
  assert.deepEqual(await readSession("pw", fresh.value), { who: "u1", renew: true });

  Date.now = () => realNow() + (MAX_AGE_S + 60) * 1000; // past expiry with no visit
  assert.equal(await readSession("pw", fresh.value), null);
});
