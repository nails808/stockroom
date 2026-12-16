/**
 * Description-based ("semantic-ish") search, fully local.
 *
 * Honest approach: this is NOT embeddings and NOT a neural model. It is a
 * tokenised TF-IDF ranking over the text Stockroom already has per asset —
 * AI description, notes, tags, name/title and source URL — with light
 * stemming (trailing -s/-es/-ing/-ed), stop-word removal and field weights
 * (tags and AI description count most). It handles "red car at sunset"
 * style queries far better than substring search because word order does not
 * matter and rare words outrank common ones, but it cannot match synonyms
 * it has never seen in the text (e.g. "automobile" will not match "car"
 * unless some field contains both). No network, no extra dependencies.
 */

const stopWords = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'at', 'to', 'for', 'with', 'and', 'or',
  'is', 'are', 'was', 'were', 'be', 'by', 'from', 'as', 'it', 'its', 'this',
  'that', 'these', 'those', 'into', 'over', 'under', 'near', 'per', 'via',
])

/** Very light stemmer: enough for plurals/verb forms in catalogue text. */
export function stem(word: string): string {
  if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3)
  if (word.length > 4 && word.endsWith('ed')) return word.slice(0, -2)
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`
  if (word.length > 3 && word.endsWith('es')) return word.slice(0, -2)
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1)
  return word
}

export function tokenise(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(word => word.length > 1 && !stopWords.has(word))
    .map(stem)
}

export type SearchDocument = {
  id: number
  /** Weighted text fields; higher weight = stronger signal. */
  fields: Array<{ text: string; weight: number }>
}

/**
 * Rank documents against a free-text query with TF-IDF. Returns ids with a
 * positive score, best first; ties keep the input order (newest first when
 * the caller passes rows in that order).
 */
export function rankDocuments(query: string, documents: SearchDocument[]): Array<{ id: number; score: number }> {
  const queryTerms = [...new Set(tokenise(query))]
  if (!queryTerms.length || !documents.length) return []

  const termCounts = documents.map(doc => {
    const counts = new Map<string, number>()
    for (const field of doc.fields) {
      for (const term of tokenise(field.text)) {
        counts.set(term, (counts.get(term) ?? 0) + field.weight)
      }
    }
    return counts
  })

  const documentFrequency = new Map<string, number>()
  for (const counts of termCounts) {
    for (const term of queryTerms) {
      if (counts.has(term)) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1)
    }
  }

  const total = documents.length
  const scored = documents.map((doc, index) => {
    const counts = termCounts[index]!
    let score = 0
    let matched = 0
    for (const term of queryTerms) {
      const tf = counts.get(term)
      if (!tf) continue
      matched++
      const df = documentFrequency.get(term) ?? 1
      const idf = Math.log(1 + total / df)
      score += (1 + Math.log(tf)) * idf
    }
    // Prefer documents matching more of the query's terms.
    if (matched > 1) score *= 1 + 0.25 * (matched - 1)
    return { id: doc.id, score, index }
  })

  return scored
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ id, score }) => ({ id, score }))
}
