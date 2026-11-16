import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_ENC_LENGTH, TokenCryptoError, decryptToken, encryptToken, importKeyring, keysFromEnv, needsReencrypt,
} from "./tokenCrypto.js";

// Chiffrement du jeton de reconnexion (AES-GCM, clé hors base, numéro de
// version de clé). TOUT est faux ici : les clés sont des octets répétés et les
// jetons des textes inventés. Aucun vrai jeton ni vraie clé dans ce fichier.
const fakeKey = (byte, length = 32) => Buffer.alloc(length, byte).toString("base64");
const FAKE_KEY_1 = fakeKey(0x11);
const FAKE_KEY_2 = fakeKey(0x22);
const FAKE_TOKEN = "faux-jeton-de-reconnexion-pour-les-tests";
const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

const code = (expected) => (err) => err instanceof TokenCryptoError && err.code === expected;

test("a token encrypted for an account is read back by the same account", async () => {
  const keyring = await importKeyring({ 1: FAKE_KEY_1 });
  const { enc, keyVersion } = await encryptToken(keyring, FAKE_TOKEN, { userId: USER_A });
  assert.equal(keyVersion, 1);
  assert.equal(await decryptToken(keyring, enc, keyVersion, { userId: USER_A }), FAKE_TOKEN);
});

test("the stored text never shows the token and fits the database column", async () => {
  const keyring = await importKeyring({ 1: FAKE_KEY_1 });
  const { enc } = await encryptToken(keyring, FAKE_TOKEN, { userId: USER_A });
  assert.match(enc, /^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/, "vecteur (12 octets) puis texte chiffré, en base64url");
  assert.ok(!enc.includes(FAKE_TOKEN));
  assert.ok(!Buffer.from(enc.split(".")[1], "base64url").toString("latin1").includes(FAKE_TOKEN));
  assert.equal(MAX_ENC_LENGTH, 4096, "même limite que la contrainte calendar_connections_token_length");
  const longest = await encryptToken(keyring, "x".repeat(2048), { userId: USER_A });
  assert.ok(longest.enc.length <= MAX_ENC_LENGTH, `${longest.enc.length} caractères`);
});

test("two encryptions of the same token differ (fresh random vector each time)", async () => {
  const keyring = await importKeyring({ 1: FAKE_KEY_1 });
  const a = await encryptToken(keyring, FAKE_TOKEN, { userId: USER_A });
  const b = await encryptToken(keyring, FAKE_TOKEN, { userId: USER_A });
  assert.notEqual(a.enc, b.enc);
  assert.notEqual(a.enc.split(".")[0], b.enc.split(".")[0]);
  assert.equal(await decryptToken(keyring, b.enc, 1, { userId: USER_A }), FAKE_TOKEN);
});

test("a stored token cannot be read for another account, another provider or another key version", async () => {
  const keyring = await importKeyring({ 1: FAKE_KEY_1, 2: FAKE_KEY_2 });
  const old = await importKeyring({ 1: FAKE_KEY_1 });
  const { enc } = await encryptToken(old, FAKE_TOKEN, { userId: USER_A });
  await assert.rejects(decryptToken(keyring, enc, 1, { userId: USER_B }), code("decrypt_failed"));
  await assert.rejects(decryptToken(keyring, enc, 1, { userId: USER_A, provider: "autre" }), code("decrypt_failed"));
  await assert.rejects(decryptToken(keyring, enc, 2, { userId: USER_A }), code("decrypt_failed"));
  assert.equal(await decryptToken(keyring, enc, 1, { userId: USER_A }), FAKE_TOKEN);
});

test("a modified stored text is refused (authenticated encryption)", async () => {
  const keyring = await importKeyring({ 1: FAKE_KEY_1 });
  const { enc } = await encryptToken(keyring, FAKE_TOKEN, { userId: USER_A });
  const [iv, ct] = enc.split(".");
  const flip = (text, i) => text.slice(0, i) + (text[i] === "A" ? "B" : "A") + text.slice(i + 1);
  await assert.rejects(decryptToken(keyring, `${iv}.${flip(ct, 3)}`, 1, { userId: USER_A }), code("decrypt_failed"));
  await assert.rejects(decryptToken(keyring, `${flip(iv, 3)}.${ct}`, 1, { userId: USER_A }), code("decrypt_failed"));
  await assert.rejects(decryptToken(keyring, `${iv}.${ct.slice(0, -4)}`, 1, { userId: USER_A }), code("decrypt_failed"));
});

test("the wrong key under the same version number is refused", async () => {
  const { enc } = await encryptToken(await importKeyring({ 1: FAKE_KEY_1 }), FAKE_TOKEN, { userId: USER_A });
  await assert.rejects(decryptToken(await importKeyring({ 1: FAKE_KEY_2 }), enc, 1, { userId: USER_A }), code("decrypt_failed"));
});

test("key rotation: old tokens stay readable, new ones use the highest version", async () => {
  const before = await importKeyring({ 1: FAKE_KEY_1 });
  const stored = await encryptToken(before, FAKE_TOKEN, { userId: USER_A });
  const after = await importKeyring({ 2: FAKE_KEY_2, 1: FAKE_KEY_1 });
  assert.equal(after.current, 2);
  assert.equal(await decryptToken(after, stored.enc, stored.keyVersion, { userId: USER_A }), FAKE_TOKEN);
  assert.equal(needsReencrypt(after, stored.keyVersion), true);
  const again = await encryptToken(after, FAKE_TOKEN, { userId: USER_A });
  assert.equal(again.keyVersion, 2);
  assert.equal(needsReencrypt(after, again.keyVersion), false);
  // Clé 1 retirée : l'ancien jeton devient illisible, avec une erreur nette.
  const only2 = await importKeyring({ 2: FAKE_KEY_2 });
  await assert.rejects(decryptToken(only2, stored.enc, 1, { userId: USER_A }), code("unknown_key_version"));
});

test("only 32-byte keys with a plain version number are accepted", async () => {
  await assert.rejects(importKeyring({}), code("no_key"));
  await assert.rejects(importKeyring(null), code("no_key"));
  for (const bad of [fakeKey(0x11, 16), fakeKey(0x11, 31), fakeKey(0x11, 33), "", "pas du base64 !", 42, null]) {
    await assert.rejects(importKeyring({ 1: bad }), code("bad_key"), String(bad));
  }
  for (const version of ["0", "-1", "1.5", "v1", "40000", ""]) {
    await assert.rejects(importKeyring({ [version]: FAKE_KEY_1 }), code("bad_key_version"), version);
  }
  const keyring = await importKeyring({ 1: FAKE_KEY_1 });
  assert.equal(keyring.keys.get(1).extractable, false, "la clé importée ne peut pas être relue");
});

test("unreadable stored text, bad version or bad token are refused cleanly", async () => {
  const keyring = await importKeyring({ 1: FAKE_KEY_1 });
  for (const bad of ["", "abc", "a.b", null, undefined, 12, "x".repeat(MAX_ENC_LENGTH + 1), "AAAAAAAAAAAAAAAA.", "AAAA AAAA.BBBB"]) {
    await assert.rejects(decryptToken(keyring, bad, 1, { userId: USER_A }), code("bad_format"), String(bad).slice(0, 20));
  }
  const { enc } = await encryptToken(keyring, FAKE_TOKEN, { userId: USER_A });
  for (const version of [0, 3, "1", null, 1.5]) {
    await assert.rejects(decryptToken(keyring, enc, version, { userId: USER_A }), code("unknown_key_version"), String(version));
  }
  for (const bad of ["", null, undefined, 12, "x".repeat(2049)]) {
    await assert.rejects(encryptToken(keyring, bad, { userId: USER_A }), code("bad_token"));
  }
  for (const badUser of ["", null, undefined, 12]) {
    await assert.rejects(encryptToken(keyring, FAKE_TOKEN, { userId: badUser }), code("bad_user"));
    await assert.rejects(decryptToken(keyring, enc, 1, { userId: badUser }), code("bad_user"));
  }
});

test("no error ever carries the token, the stored text or a key", async () => {
  const keyring = await importKeyring({ 1: FAKE_KEY_1 });
  const { enc } = await encryptToken(keyring, FAKE_TOKEN, { userId: USER_A });
  const errors = [];
  const grab = (promise) => promise.then(() => assert.fail("devait échouer"), (err) => errors.push(err));
  await grab(decryptToken(keyring, enc, 1, { userId: USER_B }));
  await grab(decryptToken(keyring, `${enc}x`, 1, { userId: USER_A }));
  await grab(decryptToken(keyring, FAKE_TOKEN, 1, { userId: USER_A }));
  await grab(encryptToken(keyring, `${FAKE_TOKEN}${"x".repeat(2049)}`, { userId: USER_A }));
  await grab(importKeyring({ 1: `${FAKE_KEY_1}zz` }));
  assert.equal(errors.length, 5);
  for (const err of errors) {
    const shown = `${err.message} ${err.stack} ${JSON.stringify(err)} ${JSON.stringify(Object.entries(err))}`;
    for (const secret of [FAKE_TOKEN, enc, enc.split(".")[1], FAKE_KEY_1]) assert.ok(!shown.includes(secret), err.code);
    assert.equal(err.cause, undefined, "pas d'erreur d'origine attachée");
  }
});

test("keys are read from AGENDA_TOKEN_KEY_V<n> names only", () => {
  assert.deepEqual(keysFromEnv({
    AGENDA_TOKEN_KEY_V1: FAKE_KEY_1, AGENDA_TOKEN_KEY_V2: FAKE_KEY_2,
    AGENDA_TOKEN_KEY: "ignorée", AGENDA_TOKEN_KEY_V0: "ignorée", AGENDA_TOKEN_KEY_V01: "ignorée",
    SUPABASE_URL: "https://projetfictif.supabase.co", AGENDA_TOKEN_KEY_V3: "",
  }), { 1: FAKE_KEY_1, 2: FAKE_KEY_2 });
  assert.deepEqual(keysFromEnv({}), {});
  assert.deepEqual(keysFromEnv(null), {});
});
