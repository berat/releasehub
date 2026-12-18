import type { AIProvider } from './config.js'
import type { PullRequest } from './github.js'
import { prefilterPRs } from './prefilter.js'

// Approximate token counts based on real prompt structure
const SYSTEM_PROMPT_TOKENS = 450
const INPUT_TOKENS_PER_PR = 160  // title + labels + body snippet + formatting
const OUTPUT_TOKENS_PER_PR = 90  // JSON object per PR

// Pricing per 1M tokens (USD) — as of December 2026 (Gemini: rate from January 2027)
const PRICING: Record<AIProvider, { input: number; output: number; model: string }> = {
  anthropic: { input: 2.00, output: 10.00, model: 'claude-sonnet-5-5' },
  openai:    { input: 0.10, output: 0.50,  model: 'gpt-6-luna' },
  gemini:    { input: 1.50, output: 7.50,  model: 'gemini-3.8-flash' },
}

export interface CostEstimate {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  costUsd: number
  model: string
}

export function estimateCostForPRs(prs: PullRequest[], provider: AIProvider): CostEstimate {
  const { toAnalyze } = prefilterPRs(prs)
  return estimateCost(toAnalyze.length, provider)
}

export function estimateCost(prCount: number, provider: AIProvider): CostEstimate {
  const inputTokens = SYSTEM_PROMPT_TOKENS + INPUT_TOKENS_PER_PR * prCount
  const outputTokens = OUTPUT_TOKENS_PER_PR * prCount
  const totalTokens = inputTokens + outputTokens

  const { input, output, model } = PRICING[provider]
  const costUsd = (inputTokens / 1_000_000) * input + (outputTokens / 1_000_000) * output

  return { inputTokens, outputTokens, totalTokens, costUsd, model }
}

export function formatCostEstimate(estimate: CostEstimate): string {
  const { inputTokens, outputTokens, totalTokens, costUsd, model } = estimate
  const costStr = costUsd < 0.01 ? '<$0.01' : `~$${costUsd.toFixed(3)}`
  return `~${totalTokens.toLocaleString()} tokens (${inputTokens.toLocaleString()} in / ${outputTokens.toLocaleString()} out) via ${model} — est. ${costStr}`
}
