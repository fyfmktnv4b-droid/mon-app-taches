import { test } from "node:test";
import assert from "node:assert/strict";
import {
  REAL_GOOGLE_AUTH_ORIGIN, fakeGoogleOrigin, realGoogleAddresses, consentRedirect, grantedScopes,
  SCOPE_EVENTS, SCOPE_LIST, CONSENT_MODES,
} from "./fakeGoogle.js";
import { isPlausibleState } from "../../supabase/functions/agenda/agendaServerLogic.js";

// Faux écran d'accord Google du banc : règles pures, sans serveur ni Chrome.

const RETURN = "http://127.0.0.1:5555/agenda-retour.html";

test("the fake Google lives on a *.supabase.co name, so the bench resolver sends it to the fake server", () => {
  assert.equal(fakeGoogleOrigin(4321), "http://faux-google.supabase.co:4321");
  assert.equal(REAL_GOOGLE_AUTH_ORIGIN, "https://accounts.google.com");
});

test("realGoogleAddresses finds every real Google host, and nothing else", () => {
  const text = [
    `location.assign("https://accounts.google.com/o/oauth2/v2/auth")`,
    `fetch("https://oauth2.googleapis.com/token")`,
    `"www.googleapis.com/calendar/v3"`,
    `"lh3.googleusercontent.com/a"`,
    `"http://faux-google.supabase.co:4321/o/oauth2/v2/auth"`,
    `"https://projetfictif.supabase.co"`,
    `"google agenda"`,
  ].join("\n");
  assert.deepEqual(realGoogleAddresses(text), [
    "accounts.google.com", "oauth2.googleapis.com", "www.googleapis.com", "lh3.googleusercontent.com",
  ]);
  assert.deepEqual(realGoogleAddresses(`const x = "${fakeGoogleOrigin(4321)}";`), []);
});

test("full consent returns a code, the same state and both rights", () => {
  const url = new URL(consentRedirect({ mode: "full", redirectUri: RETURN, state: "S1", code: "C1" }));
  assert.equal(`${url.origin}${url.pathname}`, RETURN);
  assert.equal(url.searchParams.get("code"), "C1");
  assert.equal(url.searchParams.get("state"), "S1");
  assert.deepEqual(url.searchParams.get("scope").split(" ").sort(), [SCOPE_LIST, SCOPE_EVENTS].sort());
  assert.equal(url.searchParams.has("error"), false);
});

test("partial consent: only the right that was ticked comes back in « scope »", () => {
  const listRefused = new URL(consentRedirect({ mode: "partial-list", redirectUri: RETURN, state: "S", code: "C" }));
  assert.equal(listRefused.searchParams.get("scope"), SCOPE_EVENTS);
  const eventsRefused = new URL(consentRedirect({ mode: "partial-events", redirectUri: RETURN, state: "S", code: "C" }));
  assert.equal(eventsRefused.searchParams.get("scope"), SCOPE_LIST);
  assert.deepEqual(grantedScopes("partial-list"), [SCOPE_EVENTS]);
  assert.deepEqual(grantedScopes("partial-events"), [SCOPE_LIST]);
});

test("access_denied comes back with the state and without any code", () => {
  const url = new URL(consentRedirect({ mode: "denied", redirectUri: RETURN, state: "S", code: "C" }));
  assert.equal(url.searchParams.get("error"), "access_denied");
  assert.equal(url.searchParams.get("state"), "S");
  assert.equal(url.searchParams.has("code"), false);
  assert.deepEqual(grantedScopes("denied"), []);
});

test("bad-state returns a code but a state that is not the one sent", () => {
  const url = new URL(consentRedirect({ mode: "bad-state", redirectUri: RETURN, state: "S", code: "C" }));
  assert.equal(url.searchParams.get("code"), "C");
  assert.notEqual(url.searchParams.get("state"), "S");
  assert.ok(url.searchParams.get("state"));
});

test("bad-state keeps the real server's format: the forged state is well formed, so it reaches the server", () => {
  for (const state of ["A".repeat(43), "B".repeat(21) + "-" + "c".repeat(21), "x".repeat(42) + "A"]) {
    assert.ok(isPlausibleState(state));
    const forged = new URL(consentRedirect({ mode: "bad-state", redirectUri: RETURN, state, code: "C" })).searchParams.get("state");
    assert.ok(isPlausibleState(forged), `state falsifié mal formé : ${forged.length} caractères`);
    assert.notEqual(forged, state);
  }
});

test("an unknown consent mode is refused rather than silently treated as full", () => {
  assert.deepEqual(CONSENT_MODES, ["full", "partial-list", "partial-events", "denied", "bad-state"]);
  assert.throws(() => consentRedirect({ mode: "oui", redirectUri: RETURN, state: "S", code: "C" }), /mode/);
});
