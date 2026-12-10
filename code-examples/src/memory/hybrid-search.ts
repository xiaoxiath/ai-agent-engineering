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
}

export interface SearchHit {
  readonly id: string;
  readonly score: number;
  readonly text: string;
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

export function bm25Rank(
  docs: readonly IndexedDocument[],
  query: string,
  k1 = 1.5,
  b = 0.75
): SearchHit[] {
  const queryTerms = tokenize(query);
  const tokenizedDocs = docs.map((d) =>
    tokenize(d.contextHeader ? `${d.contextHeader} ${d.text}` : d.text)
  );
  const N = docs.length;
  if (N === 0 || queryTerms.length === 0) return [];

  const avgdl = tokenizedDocs.reduce((sum, t) => sum + t.length, 0) / N || 1;
  const df = new Map<string, number>();
  for (const tokens of tokenizedDocs) {
    for (const unique of new Set(tokens)) {
      df.set(unique, (df.get(unique) ?? 0) + 1);
    }
  }

  return docs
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

/**
 * Combines positive-score BM25 lexical candidates and positive-similarity dense
 * candidates using Reciprocal Rank Fusion (RRF: score = sum(1 / (k + rank))).
 */
export function hybridSearchRRF(
  docs: readonly IndexedDocument[],
  query: string,
  queryEmbedding: readonly number[],
  topK = 5,
  rrfK = 60
): SearchHit[] {
  const lexical = bm25Rank(docs, query);
  const dense = docs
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
