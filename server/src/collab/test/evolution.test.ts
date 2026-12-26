import assert from 'node:assert/strict'
import test from 'node:test'
import { baseline, evaluate, learn, trial, type Sample } from '../evolution.ts'
import { candidate, holdout, regression } from '../examples/evolution.ts'

test('从纠错样本归纳字段选择，只准试用，不修改现有策略', () => {
  const outcome = evaluate(baseline, candidate, holdout)
  assert.equal(outcome.decision, 'trial')
  assert.equal(outcome.before.correct, 2)
  assert.equal(outcome.after.correct, 6)
  assert.equal(baseline.B, '材质')
  assert.ok(Object.isFrozen(candidate))
})

test('样本太少、字段存在歧义时不学习', () => {
  const one: Sample = {schema: 'C', data: {质料: '麻', 面料: '麻'}, expected: '麻'}
  assert.deepEqual(learn(baseline, [one]), baseline)
  assert.deepEqual(learn(baseline, [one, one]), baseline)
  assert.deepEqual(learn(baseline, [holdout[2], holdout[2]]), baseline)
  assert.deepEqual(learn(baseline, holdout.slice(2, 3)), baseline)
})

test('拒绝新增权限、错误值、不完整评估和没有改进的策略', () => {
  assert.equal(evaluate(baseline, {...candidate, B: '内部备注'}, holdout).decision, 'reject_scope')
  assert.equal(evaluate(baseline, {...candidate, C: '面料'}, holdout).decision, 'reject_quality')
  assert.equal(evaluate(baseline, baseline, holdout).decision, 'reject_quality')
  assert.equal(evaluate(baseline, candidate, holdout.slice(1, 3)).decision, 'reject_coverage')
})

test('试用遇到冲突或无回执均退回原策略，成功也仅限本地试用', () => {
  assert.equal(trial(baseline, candidate, holdout, regression).active, baseline)
  assert.equal(trial(baseline, candidate, holdout, []).status, 'rolled_back')
  const ok: Sample = {schema: 'B', data: {质料: '绢'}, expected: '绢'}
  assert.equal(trial(baseline, candidate, holdout, [ok]).status, 'trial_only')
})
