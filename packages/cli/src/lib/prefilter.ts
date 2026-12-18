import type { PullRequest } from './github.js'
import type { AnalyzedChange } from './ai.js'

// Patterns that are always internal - no need to send to AI.
// perf: is left to the AI because speed-ups are visible to users.
const INTERNAL_PATTERNS = [
  /^(chore|ci|build|test|tests|refactor|style)(\(.+\))?:/i,
  /^fix\(deps(-dev)?\):/i,
  /^bump\s+\S+\s+(from|to)\s+v?\d/i,
  /^update\s+(\S+\s+)?(deps|dependency|dependencies)\b/i,
  /^merge\s(branch|pull\srequest)/i,
  /^(release|version)\s*v?\d/i,
  /^\[snyk\]/i,
]

const INTERNAL_LABELS = ['dependencies', 'ci', 'chore', 'internal', 'skip-changelog']
const INTERNAL_AUTHORS = ['dependabot[bot]', 'renovate[bot]', 'snyk-bot']

// "feat!: ..." / "refactor(api)!: ..." or a breaking label: never hide without the AI seeing it
function isBreaking(pr: PullRequest): boolean {
  return /^\w+(\(.+\))?!:/.test(pr.title) || pr.labels.some(l => /breaking/i.test(l))
}

export interface PrefilterResult {
  toAnalyze: PullRequest[]
  prefiltered: AnalyzedChange[]
}

export function prefilterPRs(prs: PullRequest[]): PrefilterResult {
  const toAnalyze: PullRequest[] = []
  const prefiltered: AnalyzedChange[] = []

  for (const pr of prs) {
    const isInternalByTitle = INTERNAL_PATTERNS.some(p => p.test(pr.title))
    const isInternalByLabel = pr.labels.some(l => INTERNAL_LABELS.includes(l.toLowerCase()))

    const isBot = INTERNAL_AUTHORS.includes(pr.author)

    if (!isBreaking(pr) && (isInternalByTitle || isInternalByLabel || isBot)) {
      prefiltered.push({
        original_title: pr.title,
        rewritten_title: pr.title,
        category: 'internal',
        visible: false,
        confidence: 1,
        reasoning: 'Pre-filtered: matched internal pattern',
      })
    } else {
      toAnalyze.push(pr)
    }
  }

  return { toAnalyze, prefiltered }
}
