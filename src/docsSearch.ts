// =============================================================================
// HYDRA-UMC-SERVER - src/docsSearch.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The search of the documentation of the installation, as this server relays it to HYDRA-UMC-DOCS-QA.
//
// The question is checked here (a question that is empty, too long or with a number of sections that is not a whole number is refused before anything is sent), and the
// answer of the service is rebuilt into the closed shape of the contract (`DocsAnswer` of the SDK) instead of being handed on as it came: only the fields the contract
// names survive, the name of a document loses its folders, the text of a section is cut, and an answer that is not a documentation answer is refused. Nothing here
// changes anything: it is a read, and no machine is moved by it.

/** The most characters of a question; the service builds a vector from it, so a book pasted in is not a question. */
export const DOCS_QUESTION_MAX = 500;
/** The most sections one question may ask for (the service allows more; a help window has no use for them). */
export const DOCS_TOP_K_MAX = 20;
export const DOCS_TOP_K_DEFAULT = 5;
/** The most characters of the text of one section handed on; the whole section is in the document its citation names. */
export const DOCS_TEXT_MAX = 4000;
/** The most sections of an answer that are believed (a service that sends more than were asked for is not believed). */
export const DOCS_RESULTS_MAX = DOCS_TOP_K_MAX;

export interface DocsQuery { q: string; topK: number }
export interface DocsPassage { citation: string; source: string; heading: string; text: string; answer?: string; score: number; coverage: number }
export interface DocsCorpus { release?: string | null; signed: boolean; builtAtMs?: number }
export interface DocsAnswer { question: string; answerable: boolean; reason?: string; results: DocsPassage[]; corpus?: DocsCorpus }

/** The question and the number of sections of a request, or the reason it is refused. Only the first value of a repeated parameter is looked at; a list or an object is refused. */
export function parseDocsQuery(query: unknown): DocsQuery | { error: string } {
  const source = query && typeof query === "object" ? (query as Record<string, unknown>) : {};
  const q = source.q;
  if (typeof q !== "string" || !q.trim()) return { error: "q must be the question, 1-500 characters" };
  if (q.length > DOCS_QUESTION_MAX) return { error: "q must be the question, 1-500 characters" };
  // a control character in a question is never text a person wrote
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(q)) return { error: "q must be the question, 1-500 characters" };
  const raw = source.top_k;
  if (raw === undefined) return { q: q.trim(), topK: DOCS_TOP_K_DEFAULT };
  if (typeof raw !== "string" || !/^[0-9]{1,3}$/.test(raw)) return { error: "top_k must be a whole number from 1 to 20" };
  const topK = Number(raw);
  if (topK < 1 || topK > DOCS_TOP_K_MAX) return { error: "top_k must be a whole number from 1 to 20" };
  return { q: q.trim(), topK };
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
/** The name of a document without the folders of the machine it was read on (either kind of slash). */
export const baseName = (name: string): string => name.replace(/^.*[\\/]/, "");
/** A citation is `source#index@sha256`: its source loses the folders, the rest stays as the service wrote it. */
const citationWithoutFolders = (citation: string): string => {
  const at = citation.search(/#\d+(@|$)/);
  return at < 0 ? baseName(citation) : baseName(citation.slice(0, at)) + citation.slice(at);
};

function passageOf(raw: unknown): DocsPassage | null {
  if (!isObject(raw) || !isObject(raw.chunk)) return null;
  const chunk = raw.chunk;
  if (typeof raw.citation !== "string" || typeof chunk.source !== "string" || typeof chunk.heading !== "string" || typeof chunk.text !== "string") return null;
  if (!isNumber(raw.score) || !isNumber(raw.coverage)) return null;
  const passage: DocsPassage = {
    citation: citationWithoutFolders(raw.citation),
    source: baseName(chunk.source),
    heading: chunk.heading,
    text: chunk.text.length > DOCS_TEXT_MAX ? chunk.text.slice(0, DOCS_TEXT_MAX) : chunk.text,
    score: raw.score,
    coverage: raw.coverage,
  };
  if (typeof raw.answer === "string") passage.answer = raw.answer.length > DOCS_TEXT_MAX ? raw.answer.slice(0, DOCS_TEXT_MAX) : raw.answer;
  return passage;
}

/** The answer of the service in the shape of the contract, or null when it is not an answer of the documentation service (the caller then answers 502). */
export function shapeDocsAnswer(raw: unknown, asked: DocsQuery): DocsAnswer | null {
  if (!isObject(raw) || typeof raw.answerable !== "boolean" || !Array.isArray(raw.results)) return null;
  if (raw.results.length > DOCS_RESULTS_MAX) return null;
  const results: DocsPassage[] = [];
  for (const item of raw.results) {
    const passage = passageOf(item);
    if (!passage) return null;
    results.push(passage);
  }
  // a service that says it cannot answer gives no sections, whatever it sent
  const answerable = raw.answerable && results.length > 0;
  const shaped: DocsAnswer = { question: asked.q, answerable, results: answerable ? results : [] };
  if (!answerable) shaped.reason = typeof raw.reason === "string" && raw.reason ? raw.reason.slice(0, 300) : "the documentation has nothing that answers this question";
  if (isObject(raw.corpus) && typeof raw.corpus.signed === "boolean") {
    const corpus: DocsCorpus = { signed: raw.corpus.signed };
    if (typeof raw.corpus.release === "string" || raw.corpus.release === null) corpus.release = raw.corpus.release;
    if (isNumber(raw.corpus.builtAtMs) && Number.isInteger(raw.corpus.builtAtMs)) corpus.builtAtMs = raw.corpus.builtAtMs;
    shaped.corpus = corpus;
  }
  return shaped;
}
