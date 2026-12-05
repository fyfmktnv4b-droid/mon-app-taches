import { test } from "node:test";
import assert from "node:assert/strict";
import { maskEmail, makeMarker, parseMarker, cacheOwner, MIXED_OWNERS, parseTasksRead, tasksNeverRead } from "./lastUserLogic.js";

test("maskEmail keeps only the first letter and the domain", () => {
  assert.equal(maskEmail("utilisateur@example.test"), "u…@example.test");
  assert.equal(maskEmail("a@example.test"), "a…@example.test");
});

test("maskEmail refuses what is not an address", () => {
  for (const value of [undefined, null, "", "pas-une-adresse", "@example.test", "b@", 42]) {
    assert.equal(maskEmail(value), null, String(value));
  }
});

test("a marker never contains the full address", () => {
  const marker = makeMarker("user-A", "utilisateur@example.test", new Date("2026-10-27T10:00:00Z"));
  assert.deepEqual(marker, { userId: "user-A", maskedEmail: "u…@example.test", at: "2026-10-27T10:00:00.000Z" });
  assert.doesNotMatch(JSON.stringify(marker), /utilisateur/);
});

test("parseMarker reads back a marker", () => {
  const marker = makeMarker("user-A", "u@example.test", new Date("2026-10-27T10:00:00Z"));
  assert.deepEqual(parseMarker(JSON.stringify(marker)), marker);
});

test("parseMarker returns null for missing or damaged values", () => {
  for (const raw of [null, undefined, "", "{", "null", "[]", "42", '{"userId":""}', '{"userId":12}', '{"at":"x"}']) {
    assert.equal(parseMarker(raw), null, String(raw));
  }
});

test("parseMarker keeps only known fields and never an unmasked address", () => {
  const parsed = parseMarker(JSON.stringify({
    userId: "user-A", maskedEmail: "utilisateur@example.test", at: "2026-10-27", access_token: "secret",
  }));
  assert.deepEqual(parsed, { userId: "user-A", maskedEmail: null, at: "2026-10-27" });
});

test("cacheOwner finds the single owner of the cached tasks", () => {
  assert.equal(cacheOwner([]), null);
  assert.equal(cacheOwner([{ user_id: "user-A" }, { user_id: "user-A" }]), "user-A");
  assert.equal(cacheOwner([{ user_id: null }, { text: "x" }]), null);
});

test("cacheOwner flags a cache holding two accounts", () => {
  assert.equal(cacheOwner([{ user_id: "user-A" }, { user_id: "user-B" }]), MIXED_OWNERS);
  assert.notEqual(MIXED_OWNERS, "user-A");
});

// --- « Message ou texte vide habituel » : la table de vérité, case par case --

// Une vraie tâche porte `updated_at` (posé par le serveur seul) ; une tâche
// créée hors-ligne et pas encore relue ne l'a pas.
const COPIES = {
  "copie vide": [],
  "provisoires seulement": [{ id: "p" }],
  "vraies tâches": [{ id: "r", updated_at: "2026-12-01T10:00:00Z" }, { id: "p" }],
};
const MARKS = {
  "repère absent": { mark: null, deletePending: false },
  "repère d'un autre compte": { mark: { userId: "user-B", hasRows: false }, deletePending: false },
  "repère « lue, vide »": { mark: { userId: "user-A", hasRows: false }, deletePending: false },
  "repère « lue, avec tâches »": { mark: { userId: "user-A", hasRows: true }, deletePending: false },
  "« avec tâches » + suppression en file": { mark: { userId: "user-A", hasRows: true }, deletePending: true },
};
// true = message ; false = texte habituel. Colonnes dans l'ordre de COPIES.
const TABLE = {
  "repère absent": [true, true, false],
  "repère d'un autre compte": [true, true, false],
  "repère « lue, vide »": [false, false, false],
  "repère « lue, avec tâches »": [true, true, false],
  "« avec tâches » + suppression en file": [false, false, false],
};
for (const [markLabel, expected] of Object.entries(TABLE)) {
  Object.entries(COPIES).forEach(([copyLabel, tasks], column) => {
    test(`${markLabel} × ${copyLabel} : ${expected[column] ? "message" : "texte habituel"}`, () => {
      assert.equal(tasksNeverRead({ tasks, userId: "user-A", ...MARKS[markLabel] }), expected[column]);
    });
  });
}

test("sans repère valable, une suppression en file ne change rien : message", () => {
  for (const mark of [null, { userId: "user-B", hasRows: true }]) {
    assert.equal(tasksNeverRead({ tasks: [], userId: "user-A", mark, deletePending: true }), true);
  }
});

test("compte inconnu : jamais de message", () => {
  assert.equal(tasksNeverRead({ tasks: [], userId: null, mark: null, deletePending: false }), false);
});

test("parseTasksRead refuse un repère absent ou abîmé", () => {
  assert.deepEqual(parseTasksRead('{"userId":"user-A","hasRows":false,"autre":1}'), { userId: "user-A", hasRows: false });
  for (const raw of [null, "", "pas du JSON", "null", '{"userId":""}', '{"userId":"user-A"}', '{"userId":"user-A","hasRows":"non"}']) {
    assert.equal(parseTasksRead(raw), null, String(raw));
  }
});
