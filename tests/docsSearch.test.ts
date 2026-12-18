// =============================================================================
// HYDRA-UMC-SERVER - Unit tests for the search of the documentation (src/docsSearch.ts and src/routes/docsRoutes.ts)
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The documentation service is a real HTTP server of this test that answers what the real one answers (a /query with the sections found); nothing here reads a document.
// Not proved here: the real HYDRA-UMC-DOCS-QA answering through this relay on a machine.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { baseName, DOCS_QUESTION_MAX, DOCS_RESULTS_MAX, DOCS_TEXT_MAX, DOCS_TOP_K_MAX, parseDocsQuery, shapeDocsAnswer } from "../src/docsSearch";
import { registerDocsRoutes } from "../src/routes/docsRoutes";

const asked = { q: "how do I wire the CAN bus", topK: 5 };
const section = (over: Record<string, unknown> = {}) => ({
  chunk: { source: "manual.md", heading: "CAN Bus Wiring", text: "Twisted pair CAN bus wiring needs 120 ohm termination at both ends.", index: 0, sha256: "ab".repeat(32) },
  score: 0.71, coverage: 0.8, citation: `manual.md#0@${"ab".repeat(32)}`, answer: "Twisted pair CAN bus wiring needs 120 ohm termination at both ends.", ...over,
});
const upstreamAnswer = (over: Record<string, unknown> = {}) => ({ question: asked.q, answerable: true, reason: "", results: [section()], corpus: { release: "0.8.0.0", signed: true, builtAtMs: 1760000000000 }, ...over });

test("a question of 1 to 500 characters is taken, trimmed, with 5 sections unless it asks for more", () => {
  assert.deepEqual(parseDocsQuery({ q: "  where is the stop button?  " }), { q: "where is the stop button?", topK: 5 });
  assert.deepEqual(parseDocsQuery({ q: "x".repeat(DOCS_QUESTION_MAX) }), { q: "x".repeat(DOCS_QUESTION_MAX), topK: 5 });
  assert.deepEqual(parseDocsQuery({ q: "ok", top_k: "20" }), { q: "ok", topK: DOCS_TOP_K_MAX });
  assert.deepEqual(parseDocsQuery({ q: "ok", top_k: "1" }), { q: "ok", topK: 1 });
});

test("an empty, blank, long, repeated or non-text question is refused", () => {
  for (const query of [undefined, null, "q", [], {}, { q: "" }, { q: "   " }, { q: "x".repeat(DOCS_QUESTION_MAX + 1) }, { q: ["a", "b"] }, { q: { $ne: "" } }, { q: 5 }, { q: "bell\u0007" }, { q: "nul\u0000l" }]) {
    assert.ok("error" in (parseDocsQuery(query) as object), JSON.stringify(query));
  }
  // a tab and a line break are allowed in what a person writes
  assert.ok(!("error" in (parseDocsQuery({ q: "a\tb\nc" }) as object)));
});

test("the number of sections must be a whole number from 1 to 20", () => {
  for (const top_k of ["0", "21", "-1", "1.5", "1e1", "abc", "", " 3", "0x5", "0005x", ["1", "2"], 3, "1000"]) {
    assert.ok("error" in (parseDocsQuery({ q: "ok", top_k }) as object), JSON.stringify(top_k));
  }
});

test("the answer is rebuilt in the shape of the contract and loses the fields it does not name", () => {
  const shaped = shapeDocsAnswer(upstreamAnswer({ extra: "no", token: "secret" }), asked)!;
  assert.deepEqual(shaped, {
    question: asked.q, answerable: true,
    results: [{ citation: `manual.md#0@${"ab".repeat(32)}`, source: "manual.md", heading: "CAN Bus Wiring", text: section().chunk.text, answer: section().answer, score: 0.71, coverage: 0.8 }],
    corpus: { release: "0.8.0.0", signed: true, builtAtMs: 1760000000000 },
  });
  assert.equal(JSON.stringify(shaped).includes("secret"), false);
  assert.equal("sha256" in shaped.results[0], false);
});

test("the question of the answer is the one that was asked, not the one the service says", () => {
  assert.equal(shapeDocsAnswer(upstreamAnswer({ question: "something else" }), asked)!.question, asked.q);
});

test("the folders of the machine of the service never reach the client", () => {
  const shaped = shapeDocsAnswer(upstreamAnswer({ results: [section({ citation: `C:\\Users\\root\\docs\\manual.md#3@${"cd".repeat(32)}`, chunk: { ...section().chunk, source: "/var/lib/hydra/docs/manual.md" } })] }), asked)!;
  assert.equal(shaped.results[0].source, "manual.md");
  assert.equal(shaped.results[0].citation, `manual.md#3@${"cd".repeat(32)}`);
  assert.equal(baseName("a\\b/c.md"), "c.md");
});

test("a long section is cut and an answer with too many sections is not believed", () => {
  const long = shapeDocsAnswer(upstreamAnswer({ results: [section({ chunk: { ...section().chunk, text: "t".repeat(DOCS_TEXT_MAX + 50) } })] }), asked)!;
  assert.equal(long.results[0].text.length, DOCS_TEXT_MAX);
  assert.equal(shapeDocsAnswer(upstreamAnswer({ results: Array.from({ length: DOCS_RESULTS_MAX + 1 }, () => section()) }), asked), null);
  assert.equal(shapeDocsAnswer(upstreamAnswer({ results: Array.from({ length: DOCS_RESULTS_MAX }, () => section()) }), asked)!.results.length, DOCS_RESULTS_MAX);
});

test("a question the documentation cannot answer gives no sections and a reason", () => {
  const none = shapeDocsAnswer({ question: "x", answerable: false, reason: "no section shares a word with the question", results: [section()] }, asked)!;
  assert.deepEqual([none.answerable, none.results, none.reason], [false, [], "no section shares a word with the question"]);
  // says answerable but sends nothing: it is not answerable
  const empty = shapeDocsAnswer(upstreamAnswer({ results: [] }), asked)!;
  assert.equal(empty.answerable, false);
  assert.ok(empty.reason && empty.reason.length > 0);
  assert.equal(shapeDocsAnswer({ answerable: false, results: [] }, asked)!.reason!.length > 0, true);
});

test("a service that does not answer like the documentation service is refused", () => {
  const broken: unknown[] = [null, undefined, "text", 5, [], {}, { answerable: "yes", results: [] }, { answerable: true }, { answerable: true, results: "no" },
    upstreamAnswer({ results: [null] }), upstreamAnswer({ results: [{}] }), upstreamAnswer({ results: [section({ score: "high" })] }), upstreamAnswer({ results: [section({ coverage: null })] }),
    upstreamAnswer({ results: [section({ chunk: { ...section().chunk, heading: 4 } })] }), upstreamAnswer({ results: [section({ citation: 7 })] }), upstreamAnswer({ results: [section({ score: Infinity })] })];
  for (const answer of broken) assert.equal(shapeDocsAnswer(answer, asked), null, JSON.stringify(answer));
});

test("the corpus is kept only when it says whether it is signed, and the release may be null", () => {
  assert.equal(shapeDocsAnswer(upstreamAnswer({ corpus: { release: null, signed: false, builtAtMs: 5 } }), asked)!.corpus!.release, null);
  assert.equal(shapeDocsAnswer(upstreamAnswer({ corpus: { release: 3, signed: true, builtAtMs: 1.5 } }), asked)!.corpus!.release, undefined);
  assert.equal(shapeDocsAnswer(upstreamAnswer({ corpus: { release: 3, signed: true, builtAtMs: 1.5 } }), asked)!.corpus!.builtAtMs, undefined);
  assert.equal(shapeDocsAnswer(upstreamAnswer({ corpus: { release: "1" } }), asked)!.corpus, undefined);
  assert.equal(shapeDocsAnswer(upstreamAnswer({ corpus: undefined }), asked)!.corpus, undefined);
});

// ---- the route, with a service of the test --------------------------------------------------------------------------------------------------------------------------------------

interface Seen { url: string; authorization?: string }
async function bench(reply: (seen: Seen) => { status?: number; body?: unknown; raw?: string; hang?: boolean }, options: { token?: string; noUpstream?: boolean; deadUpstream?: boolean; timeoutMs?: number; settings?: unknown; role?: string; limiter?: (req: any, res: any, next: any) => unknown } = {}) {
  const seen: Seen[] = [];
  const service = http.createServer((req, res) => {
    const entry = { url: req.url ?? "", authorization: req.headers.authorization };
    seen.push(entry);
    const r = reply(entry);
    if (r.hang) return;
    res.writeHead(r.status ?? 200, { "content-type": "application/json" });
    res.end(r.raw ?? JSON.stringify(r.body ?? {}));
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  const upstreamUrl = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
  // a port that was open a moment ago and is closed now: the connection is refused
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const deadUrl = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`;
  await new Promise((resolve) => probe.close(resolve));
  const app = express();
  registerDocsRoutes(app, {
    authenticate: (req: any, res: any, next: any) => (req.headers.authorization ? ((req.user = { username: "ana", role: options.role ?? "operator" }), next()) : res.status(401).json({ error: "no" })),
    getSettings: () => options.settings ?? {}, limiter: options.limiter ?? ((_req: any, _res: any, next: any) => next()),
    upstream: { url: options.noUpstream ? "" : options.deadUpstream ? deadUrl : upstreamUrl, token: options.token ?? "", timeoutMs: options.timeoutMs ?? 2000 },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (query: string, headers: Record<string, string> = { authorization: "x" }) => fetch(`${base}/api/docs/search${query}`, { headers });
  const close = async () => { server.closeAllConnections(); service.closeAllConnections(); await Promise.all([new Promise((r) => server.close(r)), new Promise((r) => service.close(r))]); };
  return { get, close, seen };
}

test("a signed-in account asks and gets the sections, never cached, asked for as extractive with the number it chose", async () => {
  const b = await bench(() => ({ body: upstreamAnswer() }), { token: "service-token" });
  try {
    const r = await b.get("?q=how%20do%20I%20wire%20the%20CAN%20bus&top_k=3");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    const body = await r.json() as any;
    assert.equal(body.answerable, true);
    assert.equal(body.results[0].source, "manual.md");
    const sent = new URL(b.seen[0].url, "http://x");
    assert.equal(sent.pathname, "/query");
    assert.deepEqual([sent.searchParams.get("q"), sent.searchParams.get("top_k"), sent.searchParams.get("extractive")], ["how do I wire the CAN bus", "3", "1"]);
    assert.equal(b.seen[0].authorization, "Bearer service-token", "the token of the service, never the one of the session");
  } finally { await b.close(); }
});

test("without the token of the service the relay presents the identity of the server (off here: nothing is sent), and never the token of the browser", async () => {
  const b = await bench(() => ({ body: upstreamAnswer() }));
  try {
    assert.equal((await b.get("?q=hello", { authorization: "Bearer browser-session" })).status, 200);
    assert.notEqual(b.seen[0].authorization, "Bearer browser-session");
  } finally { await b.close(); }
});

test("without a session the answer is 401 and the service is not asked", async () => {
  const b = await bench(() => ({ body: upstreamAnswer() }));
  try {
    assert.equal((await b.get("?q=hello", {})).status, 401);
    assert.equal(b.seen.length, 0);
  } finally { await b.close(); }
});

test("a bad question is 400 before the service is asked", async () => {
  const b = await bench(() => ({ body: upstreamAnswer() }));
  try {
    for (const query of ["", "?q=", "?q=%20%20", `?q=${"x".repeat(501)}`, "?q=ok&top_k=0", "?q=ok&top_k=21", "?q=ok&top_k=x", "?q=a&q=b", "?q[a]=b"]) {
      assert.equal((await b.get(query)).status, 400, query);
    }
    assert.equal(b.seen.length, 0);
  } finally { await b.close(); }
});

test("with no service configured the answer is 503, and a closed client gets 404", async () => {
  const none = await bench(() => ({ body: upstreamAnswer() }), { noUpstream: true });
  try {
    const r = await none.get("?q=hello");
    assert.equal(r.status, 503);
    assert.match(((await r.json()) as any).error, /not configured/);
  } finally { await none.close(); }
  const closed = await bench(() => ({ body: upstreamAnswer() }), { settings: { remoteAccess: { watch: false } } });
  try {
    assert.equal((await closed.get("?q=hello", { authorization: "x", "x-hydra-client": "watch" })).status, 404);
    assert.equal((await closed.get("?q=hello")).status, 200, "the phone and the browser are not the watch");
    assert.equal(closed.seen.length, 1);
  } finally { await closed.close(); }
});

test("a service that refuses, answers nonsense or answers text is 502; one that is down or slow is 503", async () => {
  for (const reply of [{ status: 500, body: { error: "x" } }, { status: 401, body: {} }, { body: { answerable: true, results: [{ nope: 1 }] } }, { raw: "not json" }, { body: [] }]) {
    const b = await bench(() => reply);
    try { assert.equal((await b.get("?q=hello")).status, 502, JSON.stringify(reply)); } finally { await b.close(); }
  }
  const slow = await bench(() => ({ hang: true }), { timeoutMs: 250 });
  try {
    const r = await slow.get("?q=hello");
    assert.equal(r.status, 503);
    assert.match(((await r.json()) as any).error, /timed out/);
  } finally { await slow.close(); }
  const down = await bench(() => ({ body: {} }), { deadUpstream: true });
  try {
    const r = await down.get("?q=hello");
    assert.equal(r.status, 503);
    assert.match(((await r.json()) as any).error, /unavailable/);
  } finally { await down.close(); }
});

test("the limit of requests is applied before the session is checked and before the service is asked", async () => {
  let calls = 0;
  const b = await bench(() => ({ body: upstreamAnswer() }), { limiter: (_req: any, res: any, next: any) => (++calls > 2 ? res.status(429).json({ error: "slow down" }) : next()) });
  try {
    assert.equal((await b.get("?q=hello")).status, 200);
    assert.equal((await b.get("?q=hello")).status, 200);
    assert.equal((await b.get("?q=hello")).status, 429);
    assert.equal((await b.get("?q=hello", {})).status, 429, "a request without a session is limited too");
    assert.equal(b.seen.length, 2, "a limited request never reaches the service");
  } finally { await b.close(); }
});

test("what the service says in a failure is not repeated to the client", async () => {
  const b = await bench(() => ({ status: 500, body: { error: "stack trace at C:\\secret\\place" } }));
  try {
    const text = await (await b.get("?q=hello")).text();
    assert.equal(text.includes("secret"), false);
  } finally { await b.close(); }
});
