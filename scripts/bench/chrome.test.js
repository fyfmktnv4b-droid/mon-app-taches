import { test } from "node:test";
import assert from "node:assert/strict";
import { Cdp, CDP_TIMEOUT_MS } from "./chrome.js";

// Commandes CDP (sans Chrome) : une commande sans réponse ne doit jamais
// bloquer le banc ; elle échoue avec un message lisible au bout du délai.

function fakeSocket() {
  const sent = [];
  const ws = { sent, send: (text) => sent.push(JSON.parse(text)), close() {} };
  ws.answer = (message) => ws.onmessage({ data: JSON.stringify(message) });
  return ws;
}

test("a command that gets its answer resolves, an error answer rejects", async () => {
  const ws = fakeSocket();
  const cdp = new Cdp(ws);
  const ok = cdp.send("Runtime.evaluate", { expression: "1" });
  ws.answer({ id: ws.sent[0].id, result: { value: 1 } });
  assert.deepEqual(await ok, { value: 1 });
  const ko = cdp.send("Page.navigate", { url: "x" });
  ws.answer({ id: ws.sent[1].id, error: { message: "refusé" } });
  await assert.rejects(ko, /Page\.navigate : refusé/);
});

test("a command without any answer fails after the time limit, naming the command", async () => {
  const ws = fakeSocket();
  const cdp = new Cdp(ws, { timeoutMs: 30 });
  const t0 = Date.now();
  await assert.rejects(cdp.send("Runtime.evaluate", { expression: "new Promise(() => {})" }), /Runtime\.evaluate : aucune réponse de Chrome après 0,03 s/);
  assert.ok(Date.now() - t0 >= 25);
});

test("an answer arriving after the time limit is ignored without crashing", async () => {
  const ws = fakeSocket();
  const cdp = new Cdp(ws, { timeoutMs: 20 });
  await assert.rejects(cdp.send("Runtime.evaluate"));
  assert.doesNotThrow(() => ws.answer({ id: ws.sent[0].id, result: {} }));
});

test("the default limit leaves room for the longest scenario waits", () => {
  assert.ok(CDP_TIMEOUT_MS >= 60000, "les attentes des scénarios vont jusqu'à 20 s ; la marge doit rester large");
});
