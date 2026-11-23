// Scénario « base locale » : la mise à niveau 2 -> 3 de storage.js dans le VRAI
// moteur IndexedDB de Chrome (les tests Node, eux, utilisent fakeIndexedDB.js).
//
// Tout se passe sur la page sonde du banc (/__bench/probe.html : même adresse
// que l'app, sans le code de l'app) : la page crée une base en version 2
// remplie comme sur un appareil, puis charge le vrai storage.js de la copie.
// Seules requêtes attendues : la page sonde et storage.js, servis par le
// serveur local de l'app. Aucune nouvelle règle d'isolation.
//
// Vérifie, dans Chrome :
//   1. version 2 -> 3 : tâches, file (ordre et clés) et routines intactes,
//      agenda_cache créé vide, la file continue de compter après ;
//   2. une ouverture en version 2 est refusée (VersionError) : pourquoi
//      DB_VERSION ne redescend jamais ;
//   3. une autre fenêtre qui garde la version 2 ouverte : l'appel est refusé
//      avec le message, puis tout marche une fois qu'elle est fermée ;
//   4. une ligne d'agenda d'un autre compte est refusée ET effacée (lire puis
//      effacer dans la même transaction, avec les vraies règles de Chrome) ;
//   5. clearLocalData vide les quatre magasins.
// La base est effacée à la fin.
import assert from "node:assert/strict";
import { hostnameOf } from "../fakeSupabase.js";

export const name = "base locale : mise à niveau 2 -> 3 dans le vrai IndexedDB de Chrome";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

// Données de forme réelle (colonnes de tasks et daily_routines, modifications de sync.js).
const FIXTURE = {
  tasks: [
    { id: "0b5d7c2e-1f1a-4c3e-9a51-0c7a3d9e2b01", user_id: USER_A, text: "Appeler le garage", urgent: true, important: false, done: false, reminder_time: "09:30:00", created_at: "2026-11-20T08:00:00.000Z", completed_at: null, updated_at: "2026-11-20T08:00:00.000Z", last_triaged_on: "2026-11-20", important_since: null },
    { id: "5e8f1a90-2b3c-4d5e-8f60-71a2b3c4d5e6", user_id: USER_A, text: "Lire le chapitre 3", urgent: null, important: null, done: false, reminder_time: null, created_at: "2026-11-21T07:10:00.000Z", completed_at: null, updated_at: "2026-11-21T07:10:00.000Z", last_triaged_on: null, important_since: null },
  ],
  queue: [
    { type: "create", rawText: "Hors-ligne", tasks: [{ id: "c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f", user_id: USER_A, text: "Hors-ligne", urgent: null, important: null, done: false, completed_at: null, created_at: "2026-11-23T06:00:00.000Z" }] },
    { type: "setTag", id: "5e8f1a90-2b3c-4d5e-8f60-71a2b3c4d5e6", tagName: "urgent", value: true },
    { type: "setDone", id: "0b5d7c2e-1f1a-4c3e-9a51-0c7a3d9e2b01", done: true, completedAt: "2026-11-23T06:05:00.000Z" },
    { type: "delete", id: "9c0d1e2f-3a4b-4c5d-9e6f-a7b8c9d0e1f2" },
  ],
  routines: [{ user_id: USER_A, local_date: "2026-11-22", checks: { eau: true, sport: false }, created_at: "2026-11-22T06:00:00.000Z", updated_at: "2026-11-22T21:00:00.000Z" }],
};
const LINK = { status: "active", calendarList: true, selectedCount: 2 };
const READ = { fetchedAt: "2026-11-23T07:12:00.000Z", days: { "2026-11-23": [{ id: "e1", calendarId: "primary", start: "09:00", end: "09:30", title: "Dentiste" }], "2026-11-24": [] } };

// Outils exécutés DANS la page (IndexedDB de Chrome, sans storage.js).
const HELPERS = `
  const DB = "mon-app-taches";
  const FIXTURE = ${JSON.stringify(FIXTURE)};
  const wipe = () => new Promise((done, fail) => {
    const req = indexedDB.deleteDatabase(DB);
    req.onsuccess = () => done();
    req.onerror = () => fail(req.error);
  });
  const openRaw = (version, upgrade) => new Promise((done, fail) => {
    const req = version === undefined ? indexedDB.open(DB) : indexedDB.open(DB, version);
    req.onupgradeneeded = () => upgrade?.(req.result);
    req.onsuccess = () => done(req.result);
    req.onerror = () => fail(req.error);
  });
  const txEnd = (tx) => new Promise((done, fail) => { tx.oncomplete = () => done(); tx.onabort = () => fail(tx.error); });
  const all = (db, store) => new Promise((done, fail) => {
    const req = db.transaction(store).objectStore(store).getAll();
    req.onsuccess = () => done(req.result);
    req.onerror = () => fail(req.error);
  });
  // Base en version 2 comme sur un appareil ; la file a déjà envoyé deux
  // modifications (ses clés commencent à 3). Rend la connexion encore ouverte.
  async function seedV2() {
    await wipe();
    const db = await openRaw(2, (d) => {
      d.createObjectStore("tasks_cache", { keyPath: "id" });
      d.createObjectStore("pending_mutations", { keyPath: "queueId", autoIncrement: true });
      d.createObjectStore("routines_cache", { keyPath: "local_date" });
    });
    const tx = db.transaction(["tasks_cache", "pending_mutations", "routines_cache"], "readwrite");
    for (const t of FIXTURE.tasks) tx.objectStore("tasks_cache").put(t);
    for (const r of FIXTURE.routines) tx.objectStore("routines_cache").put(r);
    const queue = tx.objectStore("pending_mutations");
    queue.add({ type: "delete", id: "déjà-envoyée-1" });
    queue.add({ type: "delete", id: "déjà-envoyée-2" });
    queue.delete(1);
    queue.delete(2);
    for (const m of FIXTURE.queue) queue.add(m);
    await txEnd(tx);
    const before = { tasks: await all(db, "tasks_cache"), queue: await all(db, "pending_mutations"), routines: await all(db, "routines_cache") };
    return { db, before };
  }
  const storage = await import("/storage.js");
`;

const inPage = (page, body) => page.evaluate(`(async () => { ${HELPERS} ${body} })()`);

export async function run({ page, fake, appOrigin, log }) {
  await page.goto(`${appOrigin}/__bench/probe.html`);
  const firstEntry = fake.entries.length;

  // 1. Mise à niveau 2 -> 3, données intactes.
  const up = await inPage(page, `
    const { db, before } = await seedV2();
    db.close();
    const after = { tasks: await storage.getCachedTasks(), queue: await storage.getPendingMutations(), routines: await storage.getCachedRoutines() };
    const raw = await openRaw();
    const result = { before, after, version: raw.version, stores: [...raw.objectStoreNames].sort(), agendaRows: await all(raw, "agenda_cache") };
    raw.close();
    await storage.enqueueMutation({ type: "delete", id: "nouvelle" });
    result.keysAfterEnqueue = (await storage.getPendingMutations()).map((m) => m.queueId);
    return result;
  `);
  assert.deepEqual(up.before.queue.map((m) => m.queueId), [3, 4, 5, 6], "base v2 préparée");
  assert.equal(up.before.tasks.length, FIXTURE.tasks.length);
  assert.equal(up.version, 3, "la base n'est pas passée en version 3");
  assert.deepEqual(up.stores, ["agenda_cache", "pending_mutations", "routines_cache", "tasks_cache"]);
  assert.deepEqual(up.after.tasks, up.before.tasks, "tâches modifiées par la mise à niveau");
  assert.deepEqual(up.after.queue, up.before.queue, "file modifiée par la mise à niveau (contenu, ordre ou clés)");
  assert.deepEqual(up.after.routines, up.before.routines, "routines modifiées par la mise à niveau");
  assert.deepEqual(up.agendaRows, []);
  assert.deepEqual(up.keysAfterEnqueue, [3, 4, 5, 6, 7], "une nouvelle modification ne passe pas après les anciennes");
  log(`v2 -> v3 : ${up.after.tasks.length} tâches, ${up.after.queue.length} modifications en file (clés ${up.before.queue.map((m) => m.queueId).join(", ")}), ${up.after.routines.length} routine : intactes ; agenda_cache créé vide`);

  // 2. Une app qui demande la version 2 ne peut plus ouvrir la base.
  const older = await inPage(page, `
    try { (await openRaw(2)).close(); return "ouverte"; } catch (err) { return err.name; }
  `);
  assert.equal(older, "VersionError", `ouverture en version 2 après la mise à niveau : ${older}`);
  log("ouverture en version 2 refusée par Chrome (VersionError) : DB_VERSION ne doit jamais redescendre");

  // 3. Une autre fenêtre garde la version 2 ouverte.
  const blocked = await inPage(page, `
    const { db: oldWindow, before } = await seedV2(); // ne réagit pas à versionchange
    let refused = null;
    try { await storage.getCachedTasks(); } catch (err) { refused = err.message; }
    oldWindow.close();
    let tasks = null, queue = null, version = null;
    for (let i = 0; i < 50 && version !== 3; i++) {
      await new Promise((ok) => setTimeout(ok, 50));
      try { tasks = await storage.getCachedTasks(); queue = await storage.getPendingMutations(); const raw = await openRaw(); version = raw.version; raw.close(); } catch (_err) { /* encore bloquée */ }
    }
    return { refused, sameTasks: JSON.stringify(tasks) === JSON.stringify(before.tasks), sameQueue: JSON.stringify(queue) === JSON.stringify(before.queue), version };
  `);
  assert.match(blocked.refused ?? "", /ferme les autres onglets/, `fenêtre bloquante : refus attendu avec le message, obtenu « ${blocked.refused} »`);
  assert.equal(blocked.version, 3, "la mise à niveau n'a pas repris après la fermeture de l'autre fenêtre");
  assert.ok(blocked.sameTasks && blocked.sameQueue, "données modifiées après une mise à niveau bloquée puis reprise");
  log("autre fenêtre ouverte en v2 : refus avec « ferme les autres onglets », puis v3 dès sa fermeture, données intactes");

  // 4. Copie de l'agenda : une ligne d'un autre compte est refusée et effacée.
  const agenda = await inPage(page, `
    await storage.saveAgendaLink(${JSON.stringify(USER_A)}, ${JSON.stringify(LINK)});
    await storage.saveAgendaRead(${JSON.stringify(USER_A)}, ${JSON.stringify(READ)});
    const mine = await storage.getAgendaCache(${JSON.stringify(USER_A)});
    const other = await storage.getAgendaCache(${JSON.stringify(USER_B)});
    const raw = await openRaw();
    const rowsAfter = (await all(raw, "agenda_cache")).length;
    raw.close();
    return { mine, other, rowsAfter, mineAfter: await storage.getAgendaCache(${JSON.stringify(USER_A)}) };
  `);
  assert.deepEqual(agenda.mine, { ...LINK, ...READ }, "copie de l'agenda relue différente");
  assert.equal(agenda.other, null, "la copie d'un autre compte est rendue");
  assert.equal(agenda.rowsAfter, 0, "la ligne d'un autre compte n'est pas effacée");
  assert.equal(agenda.mineAfter, null);
  log("agenda : copie relue à l'identique ; lue par un autre compte, refusée et effacée (lecture puis effacement dans une transaction)");

  // 5. clearLocalData vide les quatre magasins.
  const cleared = await inPage(page, `
    await storage.setCachedTasks(FIXTURE.tasks);
    await storage.enqueueMutation(FIXTURE.queue[0]);
    await storage.setCachedRoutine(FIXTURE.routines[0]);
    await storage.saveAgendaLink(${JSON.stringify(USER_A)}, ${JSON.stringify(LINK)});
    await storage.clearLocalData();
    const raw = await openRaw();
    const counts = {};
    for (const store of [...raw.objectStoreNames]) counts[store] = (await all(raw, store)).length;
    raw.close();
    await wipe();
    return counts;
  `);
  assert.deepEqual(cleared, { agenda_cache: 0, pending_mutations: 0, routines_cache: 0, tasks_cache: 0 });
  log("clearLocalData : les quatre magasins vides ; base effacée en fin de scénario");

  // Ce que la PAGE a demandé pendant le scénario : storage.js, au serveur local
  // de l'app, et rien d'autre. Même règle que le bilan du banc : ce que Chrome
  // tente de lui-même (hôte jamais demandé par la page) est compté à part ; le
  // piège le refuse de toute façon.
  const seen = fake.entries.slice(firstEntry);
  const byPage = seen.filter((e) => e.server !== "piege" || page.requestedHosts.has(hostnameOf(e.target)));
  const unexpected = byPage.filter((e) => !(e.server === "app" && e.kind === "ok" && e.method === "GET" && e.target.endsWith("/storage.js")));
  assert.deepEqual(unexpected.map((e) => `${e.server} ${e.method} ${e.target}`), [], "requêtes inattendues demandées par la page");
  assert.ok(byPage.length >= 1, "storage.js n'a pas été chargé depuis la copie de l'app");
  log(`requêtes de la page pendant le scénario : ${byPage.length}, toutes « GET storage.js » au serveur local de l'app ; tentatives propres à Chrome refusées par le piège : ${seen.length - byPage.length}`);
}
