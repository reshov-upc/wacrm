import { AiError, type EmbeddingsProvider } from './types'
import { aiRequestTimeoutMs } from './defaults'
import { providerHttpError, toNetworkError } from './providers/shared'
import { GEMINI_API_BASE } from './providers/gemini'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

// ============================================================
// Embeddings (OpenAI or Gemini).
//
// Used for the knowledge base's optional semantic-search path: embed
// each chunk at ingest, and embed the query at retrieval. Anthropic has
// no embeddings endpoint, so those accounts supply a separate OpenAI
// key; Gemini accounts reuse their chat key. Both models are asked for
// 1536 dims to match the `vector(1536)` column in migration 030, but the
// two vector spaces are NOT comparable: after switching between them the
// knowledge base must be reindexed.
// ============================================================

const OPENAI_EMBEDDINGS_URL = 'https://api.openai.com/v1/embeddings'

export const EMBEDDING_MODEL = 'text-embedding-3-small'
export const EMBEDDING_DIMENSIONS = 1536
export const GEMINI_EMBEDDING_MODEL = 'gemini-embedding-2'

// OpenAI accepts an array input; keep batches modest so a big re-index
// stays under request-size limits and partial failures are cheap.
const BATCH_SIZE = 96

interface EmbeddingResponse {
  data?: { embedding?: number[]; index?: number }[]
}

/** Format a vector for a pgvector column / RPC param: `[0.1,0.2,...]`.
 *  PostgREST casts this text literal to `vector`; a raw JS array does
 *  not cast reliably. */
export function toVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(',')}]`
}

/**
 * Embed a list of strings, preserving input order. Batched; throws
 * `AiError` on provider/network failure so callers can decide whether
 * to degrade (retrieval) or surface (ingest).
 */
export async function embedTexts(
  apiKey: string,
  inputs: string[],
  opts: { provider?: EmbeddingsProvider; kind?: 'query' | 'document' } = {},
): Promise<number[][]> {
  if (inputs.length === 0) return []
  if (opts.provider === 'gemini') {
    return embedWithGemini(apiKey, inputs, opts.kind ?? 'document')
  }
  const timeoutMs = aiRequestTimeoutMs()
  const out: number[][] = []

  for (let start = 0; start < inputs.length; start += BATCH_SIZE) {
    const batch = inputs.slice(start, start + BATCH_SIZE)

    let res: Response
    try {
      res = await fetch(OPENAI_EMBEDDINGS_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: EMBEDDING_MODEL, input: batch }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      throw toNetworkError(err)
    }

    if (!res.ok) {
      throw await providerHttpError('OpenAI embeddings', res)
    }

    const data = (await res.json().catch(() => null)) as EmbeddingResponse | null
    const rows = data?.data
    if (!rows || rows.length !== batch.length) {
      throw new AiError(t('ai.embeddingsMalformed'), {
        code: 'embeddings_malformed',
      })
    }

    // Sort by index so order matches the input batch regardless of how
    // the provider returns them. Require a real numeric index — defaulting
    // a missing one to 0 would silently misalign chunks with their
    // vectors (chunk N gets chunk M's embedding), so fail loud instead.
    if (rows.some((r) => typeof r.index !== 'number')) {
      throw new AiError(t('ai.embeddingsMissingIndices'), {
        code: 'embeddings_malformed',
      })
    }
    const ordered = [...rows].sort((a, b) => a.index! - b.index!)
    for (const r of ordered) {
      if (!Array.isArray(r.embedding)) {
        throw new AiError(t('ai.embeddingsMissingVector'), {
          code: 'embeddings_malformed',
        })
      }
      out.push(r.embedding)
    }
  }

  return out
}

interface GeminiEmbeddingResponse {
  embeddings?: { values?: number[] }[]
}

/**
 * Gemini's batch endpoint returns one embedding per request, in order.
 * gemini-embedding-2 takes its task as a text prefix, and pairs these
 * two prefixes for question → passage search.
 */
async function embedWithGemini(
  apiKey: string,
  inputs: string[],
  kind: 'query' | 'document',
): Promise<number[][]> {
  const timeoutMs = aiRequestTimeoutMs()
  const prefix =
    kind === 'query' ? 'task: search result | query: ' : 'title: none | text: '
  const model = `models/${GEMINI_EMBEDDING_MODEL}`
  const out: number[][] = []

  for (let start = 0; start < inputs.length; start += BATCH_SIZE) {
    const batch = inputs.slice(start, start + BATCH_SIZE)

    let res: Response
    try {
      res = await fetch(`${GEMINI_API_BASE}/${model}:batchEmbedContents`, {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          requests: batch.map((text) => ({
            model,
            content: { parts: [{ text: prefix + text }] },
            embedContentConfig: { outputDimensionality: EMBEDDING_DIMENSIONS },
          })),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      throw toNetworkError(err)
    }

    if (!res.ok) {
      throw await providerHttpError('Gemini embeddings', res)
    }

    const data = (await res.json().catch(() => null)) as GeminiEmbeddingResponse | null
    const rows = data?.embeddings
    if (!rows || rows.length !== batch.length) {
      throw new AiError(t('ai.embeddingsMalformed'), {
        code: 'embeddings_malformed',
      })
    }
    for (const r of rows) {
      if (!Array.isArray(r.values) || r.values.length !== EMBEDDING_DIMENSIONS) {
        throw new AiError(t('ai.embeddingsMissingVector'), {
          code: 'embeddings_malformed',
        })
      }
      out.push(r.values)
    }
  }

  return out
}
