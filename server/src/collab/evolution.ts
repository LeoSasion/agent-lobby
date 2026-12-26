// 有限策略空间的自迭代实验。学习器只能选择已授权字段，不能提交代码或改验收器。
export type Schema = 'A' | 'B' | 'C'
export type Observation = Readonly<Record<string, string>>
export type Sample = Readonly<{ schema: Schema, data: Observation, expected: string | null }>
export type Strategy = Readonly<Record<Schema, string>>
const schemas: readonly Schema[] = ['A', 'B', 'C']
const allowed = ['材质', '质料', '材料', '面料']
export const baseline: Strategy = Object.freeze({ A: '材质', B: '材质', C: '材质' })

function valid(strategy: Strategy): boolean {
  return Object.keys(strategy).length === schemas.length &&
    schemas.every(s => Object.hasOwn(strategy, s) && allowed.includes(strategy[s]))
}

// 只用已复核的纠错样本。至少两个不同的已核准取值匹配，且没有相互矛盾的记录，才提出字段变更。
export function learn(current: Strategy, corrections: readonly Sample[]): Strategy {
  if (!valid(current)) throw new Error('invalid baseline')
  const next = { ...current }
  for (const schema of schemas) {
    const rows = corrections.filter(r => r.schema === schema && r.expected !== null)
    if (new Set(rows.map(r => r.expected)).size < 2) continue
    const matches = allowed.filter(key => rows.every(r =>
      Object.hasOwn(r.data, key) && r.data[key] === r.expected))
    if (matches.length === 1) next[schema] = matches[0]
  }
  return Object.freeze(next)
}

type Score = { correct: number, wrong: number, abstained: number, total: number }

function score(policy: Strategy, holdout: readonly Sample[]): Score {
  let correct = 0, wrong = 0, abstained = 0
  for (const row of holdout) {
    const key = policy[row.schema]
    const value = Object.hasOwn(row.data, key) ? row.data[key] : null
    if (value === row.expected) correct++
    else if (value === null) abstained++
    else wrong++
  }
  return { correct, wrong, abstained, total: holdout.length }
}

// 仅允许隔离试用。正式升级由节点所有者的独立发布流程决定。
export function evaluate(current: Strategy, candidate: Strategy, holdout: readonly Sample[]) {
  if (!valid(current)) throw new Error('invalid baseline')
  if (!valid(candidate)) return { decision: 'reject_scope' } as const
  if (!schemas.every(s => holdout.some(r => r.schema === s && r.expected !== null)))
    return { decision: 'reject_coverage' } as const
  const before = score(current, holdout), after = score(candidate, holdout)
  const regressed = schemas.some(s => {
    const subset = holdout.filter(r => r.schema === s)
    return score(candidate, subset).correct < score(current, subset).correct
  })
  const trial = !regressed && after.correct > before.correct && after.wrong === 0
  return { decision: trial ? 'trial' : 'reject_quality', before, after } as const
}

// 试用结果一旦出现错误、越界或没有回执，立即恢复旧版本。
export function trial(current: Strategy, candidate: Strategy, holdout: readonly Sample[],
                      feedback: readonly Sample[]) {
  const report = evaluate(current, candidate, holdout)
  if (report.decision !== 'trial') return { active: current, status: report.decision }
  const check = score(candidate, feedback)
  if (!feedback.length || check.correct !== feedback.length) {
    return { active: current, status: 'rolled_back' as const }
  }
  return { active: Object.freeze({ ...candidate }), status: 'trial_only' as const }
}
