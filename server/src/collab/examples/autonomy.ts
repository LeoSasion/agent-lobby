/** Run an external Python worker against a disposable local coordinator. */
import assert from 'node:assert/strict'
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { publicId } from '../../network/signatures.ts'
import { Coordinator, type Request, type TaskReceipt } from '../coordinator.ts'
import { runWorker, type Policy } from '../runner.ts'
import { call, listen } from '../transport.ts'

const [a, b, c] = Array.from({ length: 3 }, () => generateKeyPairSync('ed25519').privateKey)
const [coordinator, worker, reviewer] = [a, b, c].map(publicId)
const dir = await mkdtemp(join(tmpdir(), 'lobby-agent-'))
const node = new Coordinator(':memory:', a)
const server = await listen(a, (actor, body) => node.handle(actor, body))
const request = (key: KeyObject, body: Request) => call(key, server.origin, coordinator, body)
const file = (name: string) => fileURLToPath(new URL(name, import.meta.url))
const scope = 'catalog', skill = 'book.lookup'
const policy: Policy = {
  origin: server.origin, coordinator, worker, scope, reviewers: [reviewer], maxJobs: 2, timeoutMs: 10_000,
  skills: [{
    skill, fields: ['title', 'year', 'source'],
    adapter: { kind: 'process', argv: [process.env.ARENA_TEST_PYTHON || 'python3',
      file('bibliography.py'), file('books.sample.json')] },
  }],
}
try {
  for (const [key, role, controller] of [[b, 'worker', '甲馆'], [c, 'reviewer', '乙馆']] as const) {
    const pair = await request(a, { op: 'invite', role, scope, controller, peer: publicId(key) })
    await call(key, server.origin, coordinator, pair)
  }
  // Publish without naming a worker. The worker checks its local permissions.
  for (const [item, criteria] of [['sample-01', '7-000-00001-5'], ['sample-02', '9787000000025']]) {
    await request(a, { op: 'publish', job: {
      item, scope, skill, reviewer, fields: ['title', 'year'], criteria,
      leaseMs: 30_000, expiresAt: Date.now() + 120_000,
    } })
  }
  const stats = await runWorker(join(dir, 'worker.sqlite'), b, policy)
  const { cards } = await request(a, { op: 'discover', scope, skill, fields: ['title'] }) as {
    cards: { skill: string, fields: string[] }[]
  }
  console.log('发现承接能力', cards.map(card => [card.skill, ...card.fields]))
  console.log('自主认领 %d 项，提交 %d 项，释放 %d 项', stats.claimed, stats.submitted, stats.released)
  assert.equal(stats.submitted, 1)
  assert.equal(stats.released, 1)
  const { receipt } = await request(c, { op: 'task', item: 'sample-01' }) as { receipt: TaskReceipt }
  const { result } = await request(c, { op: 'read', expected: receipt }) as { result: unknown }
  console.log('复核方收到', result)
  // A separate expected answer is used only to demonstrate review on fictional data.
  assert.deepEqual(result, { title: '衣纹札记（虚构样本）', year: 2024 })
  await request(c, { op: 'act', expected: receipt, commandId: 'review-01',
    action: { type: 'approve', digest: receipt.payload.digest! } })
  const { offers } = await request(a, { op: 'offers' }) as { offers: { item: string, status: string }[] }
  assert.deepEqual(offers.map(o => o.status), ['approved', 'waiting'])
  console.table(offers.map(({ item, status }) => ({ item, status })))
  console.log('未授权的第二条记录未交付，等待其他合格节点。')
} finally {
  await server.close()
  node.close()
  await rm(dir, { recursive: true, force: true })
}
