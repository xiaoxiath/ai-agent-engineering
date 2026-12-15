/**
 * Zero-Dependency Hybrid Search: BM25 + Cosine Vector + Reciprocal Rank Fusion (Ch05).
 *
 * Implements Reciprocal Rank Fusion (Cormack, Clarke & Buettcher, SIGIR 2009)
 * with positive-score candidate filtering so zero-match BM25 documents NEVER
 * receive phantom lexical rank points and outrank unique exact matches.
 */

export interface IndexedDocument {
  readonly id: string;
  readonly text: string;
  /** Optional contextual header prepended prior to lexical indexing (Contextual BM25). */
  readonly contextHeader?: string;
  readonly embedding: readonly number[];
  /**
   * Optional document-level ACL principals (Ch05 §5.5).
   * When defined, the document is ONLY visible to callers presenting at least one
   * matching principal (fail-closed when omitted or unmatched).
   */
  readonly allowedPrincipals?: readonly string[];
}

export interface SearchHit {
  readonly id: string;
  readonly score: number;
  readonly text: string;
}

/**
 * Enforces document-level ACL pre-filtering BEFORE lexical/vector scoring so unauthorized
 * documents neither enter Top-K candidates nor leak corpus statistics via BM25 IDF.
 */
export function filterAuthorizedDocs(
  docs: readonly IndexedDocument[],
  principal?: string | readonly string[]
): readonly IndexedDocument[] {
  const callerSet =
    principal === undefined
      ? null
      : new Set(Array.isArray(principal) ? principal : [principal]);
  return docs.filter((doc) => {
    if (doc.allowedPrincipals === undefined) return true;
    if (!callerSet || callerSet.size === 0) return false;
    return doc.allowedPrincipals.some((p) => callerSet.has(p));
  });
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_]+/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    if (!Number.isFinite(va) || !Number.isFinite(vb)) return 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function assertUniqueDocIds(docs: readonly IndexedDocument[]): void {
  const seen = new Set<string>();
  for (const doc of docs) {
    if (seen.has(doc.id)) {
      throw new Error(`Duplicate document id "${doc.id}" in hybrid search corpus.`);
    }
    seen.add(doc.id);
  }
}

function bm25RankAuthorized(
  authorized: readonly IndexedDocument[],
  query: string,
  k1 = 1.5,
  b = 0.75
): SearchHit[] {
  const queryTerms = tokenize(query);
  const tokenizedDocs = authorized.map((d) =>
    tokenize(d.contextHeader ? `${d.contextHeader} ${d.text}` : d.text)
  );
  const N = authorized.length;
  if (N === 0 || queryTerms.length === 0) return [];

  const avgdl = tokenizedDocs.reduce((sum, t) => sum + t.length, 0) / N || 1;
  const df = new Map<string, number>();
  for (const tokens of tokenizedDocs) {
    for (const unique of new Set(tokens)) {
      df.set(unique, (df.get(unique) ?? 0) + 1);
    }
  }

  return authorized
    .map((doc, idx) => {
      const tokens = tokenizedDocs[idx] ?? [];
      const tf = new Map<string, number>();
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);

      let score = 0;
      for (const term of queryTerms) {
        const docFreq = df.get(term) ?? 0;
        const termFreq = tf.get(term) ?? 0;
        if (termFreq === 0) continue;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        const denom = termFreq + k1 * (1 - b + b * (tokens.length / avgdl));
        score += idf * ((termFreq * (k1 + 1)) / denom);
      }
      return { id: doc.id, score, text: doc.text };
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function bm25Rank(
  docs: readonly IndexedDocument[],
  query: string,
  k1 = 1.5,
  b = 0.75,
  principal?: string | readonly string[]
): SearchHit[] {
  assertUniqueDocIds(docs);
  const authorized = filterAuthorizedDocs(docs, principal);
  return bm25RankAuthorized(authorized, query, k1, b);
}

/**
 * Combines positive-score BM25 lexical candidates and positive-similarity dense
 * candidates using Reciprocal Rank Fusion (RRF: score = sum(1 / (k + rank))),
 * enforcing document-level ACL pre-filtering once prior to both retrieval legs.
 */
export function hybridSearchRRF(
  docs: readonly IndexedDocument[],
  query: string,
  queryEmbedding: readonly number[],
  topK = 5,
  rrfK = 60,
  principal?: string | readonly string[]
): SearchHit[] {
  if (!Number.isInteger(topK) || topK <= 0) {
    throw new RangeError(`topK must be a positive integer, got: ${topK}`);
  }
  if (!Number.isFinite(rrfK) || rrfK < 0) {
    throw new RangeError(`rrfK must be a finite non-negative number, got: ${rrfK}`);
  }
  assertUniqueDocIds(docs);

  const authorized = filterAuthorizedDocs(docs, principal);
  const lexical = bm25RankAuthorized(authorized, query);
  const dense = authorized
    .map((d) => ({
      id: d.id,
      score: cosineSimilarity(d.embedding, queryEmbedding),
      text: d.text,
    }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const fused = new Map<string, { score: number; text: string }>();
  const addList = (list: readonly SearchHit[]) => {
    list.forEach((hit, idx) => {
      const prev = fused.get(hit.id);
      const contrib = 1 / (rrfK + idx + 1);
      fused.set(hit.id, { score: (prev?.score ?? 0) + contrib, text: hit.text });
    });
  };

  addList(lexical);
  addList(dense);

  return [...fused.entries()]
    .map(([id, v]) => ({ id, score: v.score, text: v.text }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, topK);
}
