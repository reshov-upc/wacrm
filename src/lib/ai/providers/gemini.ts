import { AiError, type ProviderResult } from '../types'
import { MAX_OUTPUT_TOKENS } from '../defaults'
import {
  normalizeUsage,
  providerHttpError,
  startOnUserTurn,
  toNetworkError,
  type ProviderArgs,
} from './shared'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta'

// Gemini counts its hidden "thinking" tokens against maxOutputTokens.
// Flash-Lite barely thinks, but a bigger model could spend the whole
// 1024 on thoughts and return an empty reply, so leave headroom. The
// prompt, not this cap, is what keeps replies short.
const GEMINI_MAX_OUTPUT_TOKENS = MAX_OUTPUT_TOKENS * 4

// Google returns 503 "high demand" in short bursts. Without a retry each
// one would leave a customer unanswered, so wait briefly and try again.
const RETRY_DELAYS_MS = [1_000, 3_000]
const RETRYABLE_STATUSES = new Set([500, 503])

interface GeminiResponse {
  candidates?: {
    content?: { parts?: { text?: string; thought?: boolean }[] }
  }[]
  usageMetadata?: {
    promptTokenCount?: number
    candidatesTokenCount?: number
    thoughtsTokenCount?: number
    totalTokenCount?: number
  }
}

/** `gemini-x` or `models/gemini-x` → the bare id, safe to put in a URL. */
export function geminiModelId(model: string): string {
  return encodeURIComponent(model.trim().replace(/^models\//, ''))
}

/**
 * Call Gemini's `generateContent` endpoint with the caller's own key.
 * Returns the raw assistant text + token usage (handoff parsing happens
 * in `generateReply`).
 */
export async function generateGemini(args: ProviderArgs): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs } = args

  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: startOnUserTurn(messages).map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    })),
    generationConfig: {
      maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS,
      // Steadier, more literal answers from 2.x. Google advises leaving
      // the temperature alone from Gemini 3 on.
      ...(/^(models\/)?gemini-2\./.test(model.trim()) ? { temperature: 0.2 } : {}),
    },
  })
  // One deadline across all attempts, so retries can't outlast the timeout.
  const signal = AbortSignal.timeout(timeoutMs)

  let res: Response
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(
        `${GEMINI_API_BASE}/models/${geminiModelId(model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'x-goog-api-key': apiKey,
            'Content-Type': 'application/json',
          },
          body,
          signal,
        },
      )
    } catch (err) {
      throw toNetworkError(err)
    }
    if (!RETRYABLE_STATUSES.has(res.status) || attempt >= RETRY_DELAYS_MS.length) break
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]))
  }

  if (!res.ok) {
    throw await providerHttpError('Gemini', res)
  }

  const data = (await res.json().catch(() => null)) as GeminiResponse | null
  const text = data?.candidates?.[0]?.content?.parts
    ?.filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('')
    .trim()
  if (!text) {
    throw new AiError(t('ai.emptyResponse', { provider: 'Gemini' }), {
      code: 'empty_response',
    })
  }

  const usage = data?.usageMetadata
  return {
    text,
    usage: normalizeUsage({
      prompt: usage?.promptTokenCount,
      // Thinking is billed as output, so count it as such.
      completion:
        (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
      total: usage?.totalTokenCount,
    }),
  }
}
