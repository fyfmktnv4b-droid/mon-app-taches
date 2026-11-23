// IndexedDB minimale en mémoire, pour les tests Node uniquement (Node n'en a
// pas). Jamais chargée par l'app. Elle imite le vrai navigateur sur ce dont
// dépendent les tests de storage.js (voir fakeIndexedDB.test.js) :
//   - une version plus basse que celle de la base est refusée (VersionError) ;
//   - une montée de version prévient les autres connexions (versionchange) et
//     attend (blocked) tant que l'une d'elles reste ouverte ;
//   - les demandes s'exécutent dans l'ordre, et une transaction ne se termine
//     qu'une fois toutes ses demandes servies, y compris celles faites dans
//     les rappels (lire puis écrire dans la même transaction) ;
//   - une demande en erreur annule sa transaction : ses écritures sont défaites.
// Ce qu'elle ne fait pas : index, curseurs, plages de clés, quota, plusieurs
// transactions vraiment simultanées (tout passe dans l'ordre des minuteries).
export function fakeIndexedDB() {
  const databases = new Map(); // nom -> { version, stores, connections, waiting, upgrading }
  const later = (fn) => setTimeout(fn, 0);
  const domError = (name, message = name) => Object.assign(new Error(message), { name });

  // Ordre des clés : nombres d'abord (croissants), puis textes.
  const byKey = (a, b) => {
    if (typeof a === "number" && typeof b === "number") return a - b;
    if (typeof a === "number") return -1;
    if (typeof b === "number") return 1;
    return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
  };
  const copyStore = (s) => ({ ...s, rows: new Map(s.rows) });

  // --- Transactions ---------------------------------------------------------
  function makeTx(entry, names, mode, { upgrade = false, onDone = null } = {}) {
    const tx = { mode, error: null, oncomplete: null, onerror: null, onabort: null };
    const allowed = upgrade ? null : new Set([names].flat());
    const before = new Map(); // nom du magasin -> copie prise avant sa première écriture
    let pending = 0;
    let finished = false;

    const finish = (aborted) => {
      finished = true;
      if (aborted) {
        for (const [name, copy] of before) entry.stores.set(name, copy);
        tx.onerror?.({ target: tx });
        tx.onabort?.({ target: tx });
      } else {
        tx.oncomplete?.({ target: tx });
      }
      onDone?.(aborted);
    };
    const check = () => later(() => { if (!finished && pending === 0) finish(false); });
    tx.abort = (error = domError("AbortError")) => {
      if (finished) return;
      tx.error = error;
      finish(true);
    };

    function request(run) {
      const req = { result: undefined, error: null, onsuccess: null, onerror: null, transaction: tx };
      pending++;
      later(() => {
        if (finished) return;
        try {
          req.result = run();
        } catch (err) {
          req.error = err;
        }
        if (req.error) {
          req.onerror?.({ target: req });
          tx.abort(req.error);
          return;
        }
        req.onsuccess?.({ target: req });
        pending--;
        check();
      });
      return req;
    }

    tx.objectStore = (name) => {
      if ((allowed && !allowed.has(name)) || !entry.stores.has(name)) throw domError("NotFoundError", `store ${name} not in transaction`);
      const store = () => entry.stores.get(name);
      const writing = () => {
        if (mode !== "readwrite" && !upgrade) throw domError("ReadOnlyError");
        if (finished) throw domError("TransactionInactiveError");
      };
      const remember = () => { if (!before.has(name)) before.set(name, copyStore(store())); };
      const write = (value, mustBeNew) => {
        remember();
        const s = store();
        const row = structuredClone(value);
        if (row[s.keyPath] === undefined) {
          if (!s.autoIncrement) throw domError("DataError");
          row[s.keyPath] = s.next;
        }
        const key = row[s.keyPath];
        if (mustBeNew && s.rows.has(key)) throw domError("ConstraintError");
        if (typeof key === "number" && key >= s.next) s.next = Math.floor(key) + 1;
        s.rows.set(key, row);
        return key;
      };
      return {
        get: (key) => request(() => (store().rows.has(key) ? structuredClone(store().rows.get(key)) : undefined)),
        getAll: () => request(() => [...store().rows.keys()].sort(byKey).map((k) => structuredClone(store().rows.get(k)))),
        put: (value) => { writing(); return request(() => write(value, false)); },
        add: (value) => { writing(); return request(() => write(value, true)); },
        delete: (key) => { writing(); return request(() => { remember(); store().rows.delete(key); }); },
        clear: () => { writing(); return request(() => { remember(); store().rows.clear(); }); },
      };
    };
    check();
    return tx;
  }

  // --- Connexions -----------------------------------------------------------
  function connection(entry) {
    const conn = {
      closed: false,
      onversionchange: null,
      get version() { return entry.version; },
      objectStoreNames: { contains: (name) => entry.stores.has(name) },
      createObjectStore(name, { keyPath, autoIncrement = false } = {}) {
        if (!entry.upgrading) throw domError("InvalidStateError");
        if (entry.stores.has(name)) throw domError("ConstraintError");
        entry.stores.set(name, { keyPath, autoIncrement, next: 1, rows: new Map() });
      },
      deleteObjectStore(name) {
        if (!entry.upgrading) throw domError("InvalidStateError");
        if (!entry.stores.has(name)) throw domError("NotFoundError");
        entry.stores.delete(name);
      },
      transaction(names, mode = "readonly") {
        if (conn.closed) throw domError("InvalidStateError");
        for (const name of [names].flat()) if (!entry.stores.has(name)) throw domError("NotFoundError", `store ${name} not found`);
        return makeTx(entry, names, mode);
      },
      close() {
        if (conn.closed) return;
        conn.closed = true;
        entry.connections.delete(conn);
        // Une montée de version qui attendait cette fermeture peut reprendre.
        const ready = entry.waiting.filter((w) => w.others.every((c) => c.closed));
        entry.waiting = entry.waiting.filter((w) => !ready.includes(w));
        for (const w of ready) later(w.proceed);
      },
    };
    entry.connections.add(conn);
    return conn;
  }

  return {
    open(name, version) {
      const req = { result: undefined, error: null, transaction: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      later(() => {
        let entry = databases.get(name);
        if (!entry) {
          entry = { version: 0, stores: new Map(), connections: new Set(), waiting: [], upgrading: false };
          databases.set(name, entry);
        }
        const wanted = version ?? Math.max(entry.version, 1);
        if (wanted < entry.version) {
          req.error = domError("VersionError");
          req.onerror?.({ target: req });
          return;
        }

        const proceed = () => {
          if (wanted <= entry.version) {
            req.result = connection(entry);
            req.onsuccess?.({ target: req });
            return;
          }
          const oldVersion = entry.version;
          const saved = new Map([...entry.stores].map(([n, s]) => [n, copyStore(s)]));
          entry.version = wanted;
          entry.upgrading = true;
          req.result = connection(entry);
          const tx = makeTx(entry, null, "versionchange", {
            upgrade: true,
            onDone: (aborted) => {
              entry.upgrading = false;
              req.transaction = null;
              if (aborted) {
                entry.stores = saved;
                entry.version = oldVersion;
                req.result.close();
                req.result = undefined;
                req.error = domError("AbortError");
                req.onerror?.({ target: req });
              } else {
                req.onsuccess?.({ target: req });
              }
            },
          });
          req.transaction = tx;
          try {
            req.onupgradeneeded?.({ target: req, oldVersion, newVersion: wanted });
          } catch (err) {
            tx.abort(err);
          }
        };

        if (wanted > entry.version) {
          const others = [...entry.connections];
          for (const c of others) c.onversionchange?.({ target: c, oldVersion: entry.version, newVersion: wanted });
          const stillOpen = others.filter((c) => !c.closed);
          if (stillOpen.length > 0) {
            req.onblocked?.({ target: req, oldVersion: entry.version, newVersion: wanted });
            entry.waiting.push({ others: stillOpen, proceed });
            return;
          }
        }
        proceed();
      });
      return req;
    },
  };
}
