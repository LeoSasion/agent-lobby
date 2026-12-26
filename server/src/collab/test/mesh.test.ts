import assert from 'node:assert/strict'
import test from 'node:test'
import { agents, jobs } from '../examples/swarm.ts'
import { aggregate, decide, runRound } from '../mesh.ts'

test('三个独立子进程通过回环 HTTP 回答，只形成一项有双重印证的建议', async () => {
  const { replies, conclusions } = await runRound(agents, jobs)
  assert.equal(replies.length, 3)
  assert.equal(new Set(replies.map(r => r.pid)).size, 3)
  assert.ok(replies.every(r => r.pid && r.pid !== process.pid && !r.error && r.answers.length === 4))
  assert.deepEqual(conclusions.map(c => c.status), ['候选建议', '待复核', '待复核', '待复核'])
  assert.ok('value' in conclusions[0])
  assert.equal(conclusions[0].value, '丝')
  assert.equal(conclusions[1].sources, 1)
  assert.ok('reason' in conclusions[2])
  assert.equal(conclusions[2].reason, '记录冲突')
  assert.equal(conclusions[3].controllers, 1)
  assert.deepEqual(replies[2].answers[0], { id: '01', declined: '能力不符' })
})

test('节点拒绝越权、资料缺失及能力不符的请求，未披露记录内容', () => {
  const local = { ...agents[0], allowed: ['03', '04'], records: { '01': agents[0].records['01'] } }
  assert.deepEqual(decide(local, [jobs[0], jobs[2], jobs[3]]), [
    { id: '01', declined: '未授权' }, { id: '03', declined: '无记录' }, { id: '04', declined: '能力不符' },
  ])
})

test('同一控制者切换节点或独立用户镜像同一资料，均无法凑成双重印证', () => {
  const a = { name: '甲', controller: '一', answers: [{ id: '01', source: 'A', value: '丝' }] }
  const b = { name: '乙', controller: '一', answers: [{ id: '01', source: 'B', value: '丝' }] }
  assert.equal(aggregate(jobs[0], [a, b]).status, '待复核')
  assert.equal(aggregate(jobs[0], [a, { ...a, controller: '二' }]).status, '待复核')
  assert.equal(aggregate(jobs[0], [a, { ...b, controller: '二' }]).status, '候选建议')
})

test('一毫秒截止后终止子进程，缺席不能当作同意', { timeout: 5_000 }, async () => {
  const { replies, conclusions } = await runRound(agents.slice(0, 1), jobs, 1)
  assert.equal(replies[0].error, '超时')
  assert.deepEqual(replies[0].answers, [])
  assert.ok(conclusions.every(c => c.status === '待复核' && c.sources === 0))
})
