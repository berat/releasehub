import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { GoogleGenerativeAI } from '@google/generative-ai'
import { getActiveProvider, getActiveAIKey } from './config.js'
import { AuthError, ApiError } from './errors.js'
import { prefilterPRs } from './prefilter.js'
import type { PullRequest } from './github.js'

// ─── Types ────────────────────────────────────────────────────────────────────

export type ChangeCategory = 'feature' | 'improvement' | 'bugfix' | 'breaking' | 'internal'

export interface AnalyzedChange {
  original_title: string
  rewritten_title: string
  category: ChangeCategory
  visible: boolean
  confidence: number
  reasoning: string
}

export interface AnalysisResult {
  changes: AnalyzedChange[]
}

// ─── Prompt ───────────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `You are a release communication assistant for software teams.

Your job is to analyze a list of merged pull requests and:
1. Classify each PR into a category
2. Decide if it should be visible to end users
3. Rewrite the title in clear, non-technical language for users

## Categories
- feature: New capability that users can now use
- improvement: An existing feature is faster, easier, or more reliable
- bugfix: A problem that users experienced has been fixed
- breaking: A change that requires user action or breaks existing behavior
- internal: Technical change with no user-facing impact (hide from users)

## Rules
- Refactors → internal (always)
- Dependency updates → internal (always)
- CI/CD changes → internal (always)
- Test additions → internal (unless the PR title describes a new feature)
- Breaking changes → always visible, never hide them
- When unsure: lean toward showing rather than hiding

## Rewriting rules
- Remove all technical jargon
- Write for a non-technical end user
- Present tense, action verbs ("You can now...", "Fixed an issue where...")
- Max 80 characters per rewritten title

## Output format
Return a JSON array. One object per PR. No prose, no markdown, just raw JSON.
[
  {
    "original_title": "...",
    "rewritten_title": "...",
    "category": "feature|improvement|bugfix|breaking|internal",
    "visible": true,
    "confidence": 0.95,
    "reasoning": "one sentence"
  }
]`

function buildUserPrompt(prs: PullRequest[]): string {
  const list = prs.map(pr => {
    const labels = pr.labels.length ? `\nLabels: ${pr.labels.join(', ')}` : ''
    const issues = pr.linked_issues.length ? `\nLinked issues: ${pr.linked_issues.join(', ')}` : ''
    const body = pr.body ? `\nBody: ${pr.body.slice(0, 300)}` : ''
    return `#${pr.number}: ${pr.title}${labels}${issues}${body}`
  }).join('\n\n')
  return `Analyze these ${prs.length} pull requests:\n\n${list}`
}

const CATEGORIES: ChangeCategory[] = ['feature', 'improvement', 'bugfix', 'breaking', 'internal']

export function parseResponse(raw: string): AnalyzedChange[] {
  const cleaned = raw.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
  // Models sometimes wrap the array in code fences or a sentence of prose
  const start = cleaned.indexOf('[')
  const end = cleaned.lastIndexOf(']')

  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1))
  } catch {
    throw new ApiError('The AI response was not valid JSON. Try running the command again.')
  }
  if (start === -1 || !Array.isArray(parsed)) {
    throw new ApiError('The AI response was not a list of changes. Try running the command again.')
  }

  return parsed.map((item: Partial<AnalyzedChange> | null) => {
    const title = item?.rewritten_title || item?.original_title
    if (!item || !title) throw new ApiError('The AI response had a change without a title. Try running the command again.')

    // An unknown category would silently drop the change from every output format
    const category = CATEGORIES.includes(item.category as ChangeCategory) ? item.category as ChangeCategory : 'improvement'

    return {
      original_title: item.original_title ?? title,
      rewritten_title: title,
      category,
      visible: category === 'breaking' || (category !== 'internal' && item.visible !== false),
      confidence: item.confidence ?? 0,
      reasoning: item.reasoning ?? '',
    }
  })
}

// ─── Providers ────────────────────────────────────────────────────────────────

const ANTHROPIC_MODEL = 'claude-sonnet-5-5'
const OPENAI_MODEL = 'gpt-6-luna'
const GEMINI_MODEL = 'gemini-3.8-flash'
const BATCH_SIZE = 20

async function analyzeWithAnthropic(prs: PullRequest[]): Promise<AnalyzedChange[]> {
  const key = getActiveAIKey()
  if (!key) throw new AuthError('No Anthropic key found. Run: releasehub ai add-key')

  const client = new Anthropic({ apiKey: key })
  const results: AnalyzedChange[] = []

  for (let i = 0; i < prs.length; i += BATCH_SIZE) {
    const batch = prs.slice(i, i + BATCH_SIZE)
    try {
      // Classification needs no up-front thinking. Built as a variable because
      // the installed SDK predates the `thinking` parameter (newer SDKs need Node 20).
      const params = {
        model: ANTHROPIC_MODEL,
        max_tokens: 8192,
        thinking: { type: 'between_tools' },
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user' as const, content: buildUserPrompt(batch) }],
      }
      const message = await client.messages.create(params)
      if (message.stop_reason === 'max_tokens') throw new ApiError('Anthropic response was cut off. Try a narrower tag range.')
      const content = message.content.find(block => block.type === 'text')
      if (!content) throw new ApiError('Unexpected response from Anthropic API')
      results.push(...parseResponse(content.text))
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError) {
        throw new AuthError('Anthropic API key is invalid or expired. Run: releasehub ai add-key')
      }
      throw err
    }
  }

  return results
}

async function analyzeWithOpenAI(prs: PullRequest[]): Promise<AnalyzedChange[]> {
  const key = getActiveAIKey()
  if (!key) throw new AuthError('No OpenAI key found. Run: releasehub ai add-key')

  const client = new OpenAI({ apiKey: key })
  const results: AnalyzedChange[] = []

  for (let i = 0; i < prs.length; i += BATCH_SIZE) {
    const batch = prs.slice(i, i + BATCH_SIZE)
    try {
      const completion = await client.chat.completions.create({
        model: OPENAI_MODEL,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: buildUserPrompt(batch) },
        ],
      })
      const content = completion.choices[0]?.message?.content
      if (!content) throw new ApiError('Unexpected response from OpenAI API')
      results.push(...parseResponse(content))
    } catch (err) {
      if (err instanceof OpenAI.AuthenticationError) {
        throw new AuthError('OpenAI API key is invalid or expired. Run: releasehub ai add-key')
      }
      throw err
    }
  }

  return results
}

async function analyzeWithGemini(prs: PullRequest[]): Promise<AnalyzedChange[]> {
  const key = getActiveAIKey()
  if (!key) throw new AuthError('No Gemini key found. Run: releasehub ai add-key')

  const client = new GoogleGenerativeAI(key)
  const model = client.getGenerativeModel({
    model: GEMINI_MODEL,
    systemInstruction: SYSTEM_PROMPT,
  })
  const results: AnalyzedChange[] = []

  for (let i = 0; i < prs.length; i += BATCH_SIZE) {
    const batch = prs.slice(i, i + BATCH_SIZE)
    try {
      const result = await model.generateContent(buildUserPrompt(batch))
      const content = result.response.text()
      if (!content) throw new ApiError('Unexpected response from Gemini API')
      results.push(...parseResponse(content))
    } catch (err) {
      if (err instanceof Error && /api.key.not.valid|api_key_invalid|401|403/i.test(err.message)) {
        throw new AuthError('Gemini API key is invalid or expired. Run: releasehub ai add-key')
      }
      throw err
    }
  }

  return results
}

// ─── Public API ───────────────────────────────────────────────────────────────

export async function analyzePullRequests(prs: PullRequest[]): Promise<AnalysisResult & { prefilteredCount: number }> {
  const { toAnalyze, prefiltered } = prefilterPRs(prs)
  const provider = getActiveProvider()
  let aiChanges: AnalyzedChange[] = []

  if (toAnalyze.length > 0) {
    switch (provider) {
      case 'anthropic': aiChanges = await analyzeWithAnthropic(toAnalyze); break
      case 'openai':    aiChanges = await analyzeWithOpenAI(toAnalyze); break
      case 'gemini':    aiChanges = await analyzeWithGemini(toAnalyze); break
      default: throw new ApiError(`Unsupported AI provider: ${provider}`)
    }
  }

  const changes = [...aiChanges, ...prefiltered]

  const order: Record<ChangeCategory, number> = {
    breaking: 0, feature: 1, improvement: 2, bugfix: 3, internal: 4,
  }
  changes.sort((a, b) => (order[a.category] ?? 5) - (order[b.category] ?? 5))

  return { changes, prefilteredCount: prefiltered.length }
}
