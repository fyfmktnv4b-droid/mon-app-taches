import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leftovers, prepareAppCopy, projectRef, REPO_ROOT, rewrite } from "./appCopy.js";

const read = (file) => readFileSync(join(REPO_ROOT, file), "utf8");
const ref = projectRef(read("supabaseClient.js"));

test("rewrite points the Supabase address and the CSP at the fake server", () => {
  const html = rewrite(read("index.html"), ref, 4321);
  assert.match(html, new RegExp(`connect-src 'self' http://${ref}\\.supabase\\.co:4321 ws://${ref}\\.supabase\\.co:4321;`));
  assert.deepEqual(leftovers(html, ref, 4321), []);
});

test("leftovers does catch an address that was not rewritten", () => {
  assert.deepEqual(leftovers(`fetch("https://${ref}.supabase.co/rest/v1/")`, ref, 4321), [`https://${ref}.supabase.co`]);
  assert.equal(leftovers(`"${ref}.supabase.co:9999"`, ref, 4321).length, 1);
});

test("rewrite points the real Google consent address at the fake Google of the bench", () => {
  const source = `export const GOOGLE_AUTH_ORIGIN = "https://accounts.google.com";`;
  assert.equal(rewrite(source, ref, 4321), `export const GOOGLE_AUTH_ORIGIN = "http://faux-google.supabase.co:4321";`);
  assert.deepEqual(leftovers(rewrite(source, ref, 4321), ref, 4321), []);
});

test("leftovers catches any real Google address left in the copy", () => {
  assert.deepEqual(leftovers(`fetch("https://oauth2.googleapis.com/token")`, ref, 4321), ["oauth2.googleapis.com"]);
  assert.deepEqual(leftovers(`"https://www.googleapis.com/calendar/v3"`, ref, 4321), ["www.googleapis.com"]);
  assert.deepEqual(leftovers(`"accounts.google.com/o/oauth2/revoke"`, ref, 4321), ["accounts.google.com"]);
});

test("prepareAppCopy refuses a copy that would still reach the real Google", async () => {
  // Un faux dépôt minimal, hors du vrai : un fichier de l'app vise Google en direct.
  const root = await mkdtemp(join(tmpdir(), "bench-faux-depot-"));
  try {
    await writeFile(join(root, "supabaseClient.js"), `const SUPABASE_URL = "https://${ref}.supabase.co";`);
    await writeFile(join(root, "agenda.js"), `fetch("https://www.googleapis.com/calendar/v3/users/me/calendarList");`);
    for (const sub of ["fonts", "icons", "illustrations"]) await cp(join(REPO_ROOT, "icons"), join(root, sub), { recursive: true });
    await cp(join(REPO_ROOT, "vendor"), join(root, "vendor"), { recursive: true });
    await assert.rejects(prepareAppCopy({ apiPort: 4321, repoRoot: root }), /agenda\.js: www\.googleapis\.com/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the app copy has no service worker, no test and no trace of the real addresses", async () => {
  const copy = await prepareAppCopy({ apiPort: 4321 });
  try {
    assert.ok(!copy.dir.startsWith(REPO_ROOT), "the copy must live outside the repository");
    assert.ok(existsSync(join(copy.dir, "index.html")));
    assert.ok(existsSync(join(copy.dir, "vendor", "supabase-js.esm.js")));
    assert.ok(!existsSync(join(copy.dir, "service-worker.js")));
    assert.ok(!existsSync(join(copy.dir, "assets.test.js")));
    assert.match(readFileSync(join(copy.dir, "supabaseClient.js"), "utf8"), new RegExp(`SUPABASE_URL = "http://${ref}\\.supabase\\.co:4321"`));
    // Aucune adresse Google réelle dans un fichier texte de la copie (ni dans vendor/).
    const texts = [
      ...readdirSync(copy.dir).filter((f) => /\.(js|html|css|json)$/.test(f)).map((f) => join(copy.dir, f)),
      ...readdirSync(join(copy.dir, "vendor")).map((f) => join(copy.dir, "vendor", f)),
    ];
    for (const file of texts) assert.deepEqual(leftovers(readFileSync(file, "utf8"), ref, 4321), [], file);
  } finally {
    await copy.cleanup();
  }
});
