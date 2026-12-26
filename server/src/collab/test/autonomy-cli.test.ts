import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createPrivateKey, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { publicId } from '../../network/signatures.ts'
import { Coordinator, verifyReceipt, type Request, type TaskReceipt } from '../coordinator.ts'
import { call, listen } from '../transport.ts'

const run = promisify(execFile)
const file = (name: string) => fileURLToPath(new URL('../' + name, import.meta.url))
const cli = (...args: string[]) => run(process.execPath, ['--experimental-strip-types', file('cli.ts'), ...args],
  { timeout: 25_000, killSignal: 'SIGKILL' })

test('work 通过外部 Python Agent 自主接单、提交授权字段，拒单可重新分配', async t => {
  const python = process.env.ARENA_TEST_PYTHON || 'python3'
  try { await run(python, ['--version'], { timeout: 5000 }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return t.skip('Python 3 unavailable')
    throw error
  }

  const root = await mkdtemp(join(tmpdir(), 'lobby-work-'))
  const workerDir = join(root, 'worker')
  const policy = join(root, 'policy.json')
  const host = generateKeyPairSync('ed25519').privateKey
  const reviewer = generateKeyPairSync('ed25519').privateKey
  const hostId = publicId(host), reviewerId = publicId(reviewer)
  const scope = 'catalog', skill = 'book.lookup'
  const fields = ['title', 'year', 'source']
  const node = new Coordinator(':memory:', host)
  let server: Awaited<ReturnType<typeof listen>> | undefined
  t.after(async () => {
    await server?.close()
    node.close()
    await rm(root, { recursive: true, force: true })
  })
  server = await listen(host, (actor, body) => node.handle(actor, body))
  const { origin } = server
  const send = (key: KeyObject, body: Request) => call(key, origin, hostId, body)
  const { id: workerId } = JSON.parse((await cli('init', workerDir)).stdout)
  const invite = await send(host, { op: 'invite', peer: workerId, controller: 'B', role: 'worker', scope })
  const worker = createPrivateKey(await readFile(join(workerDir, 'node.pem')))
  assert.equal(publicId(worker), workerId)
  await call(worker, origin, hostId, invite)
  await call(reviewer, origin, hostId, await send(host, {
    op: 'invite', peer: reviewerId, controller: 'C', role: 'reviewer', scope,
  }))
  const adapter = { kind: 'process', argv: [python, file('examples/bibliography.py'), file('examples/books.sample.json')] }
  await writeFile(policy, JSON.stringify({
    origin, coordinator: hostId, worker: workerId, reviewers: [reviewerId], scope,
    maxJobs: 2, timeoutMs: 10_000, skills: [{ skill, fields, adapter }],
  }), { mode: 0o600 })
  const discover: Request = { op: 'discover', scope, skill, fields: ['title'] }
  assert.deepEqual(await send(host, discover), { cards: [], next: null })
  for (const [item, criteria] of [['allowed', '7-000-00001-5'], ['private', '9787000000025']]) {
    await send(host, { op: 'publish', job: {
      item, scope, skill, fields: ['title', 'year'], reviewer: reviewerId, criteria,
      expiresAt: Date.now() + 120_000, leaseMs: 30_000,
    } })
  }
  const { stdout } = await cli('work', workerDir, policy)
  assert.doesNotMatch(stdout, /冠饰图稿|未授权样本|馆内备注|privateNote|PRIVATE KEY/)
  const { cards } = await send(host, discover) as { cards: { id: string, fields: string[] }[] }
  assert.equal(cards.length, 1)
  assert.equal(cards[0].id, workerId)
  assert.deepEqual(cards[0].fields, fields)

  const { receipt } = await send(reviewer, { op: 'task', item: 'allowed' }) as { receipt: TaskReceipt }
  const { actor, status, digest } = verifyReceipt(receipt, hostId)
  assert.equal(actor, workerId)
  assert.equal(status, 'submitted')
  assert.ok(digest)
  assert.deepEqual(await send(reviewer, { op: 'read', expected: receipt }), {
    result: { title: '衣纹札记（虚构样本）', year: 2024 },
  })
  const signed = await send(reviewer, {
    op: 'act', commandId: 'review', expected: receipt, action: { type: 'approve', digest },
  }) as TaskReceipt
  assert.equal(verifyReceipt(signed, hostId).status, 'approved')
  const { offers } = await send(host, { op: 'offers' }) as {
    offers: { item: string, version: number, status: string, worker: string | null }[]
  }
  assert.deepEqual(offers.map(({ item, version, status, worker }) => [item, version, status, worker]), [
    ['allowed', 1, 'approved', workerId], ['private', 2, 'waiting', null],
  ])
  assert.deepEqual(await send(worker, { op: 'offers' }), { offers: [], next: null })
})
