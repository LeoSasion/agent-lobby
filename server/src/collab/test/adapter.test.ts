import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { runAgent, validateAdapter, type Adapter, type AgentInput } from '../adapter.ts'

function task(): AgentInput {
  return {
    item: 'sample-1', scope: 'catalog', skill: 'lookup', criteria: '核对记录\n原件',
    fields: ['value'], expiresAt: Date.now() + 60_000,
  }
}

const program = (script: string): Adapter => ({ kind: 'process', argv: [process.execPath, '-e', script] })
const run = (code: string, input = task(), ms = 8000) => runAgent(program(code), input, ms)

test('进程适配器只转交批准的单条 JSON，不继承环境密钥，也不展开命令参数', async () => {
  const input = { ...task(), privateData: 'do-not-forward' }
  const original = process.env.AGENT_ADAPTER_TEST_PRIVATE
  process.env.AGENT_ADAPTER_TEST_PRIVATE = 'do-not-forward'
  try {
    const argv = [process.execPath, '-e', `
      const raw = require('node:fs').readFileSync(0, 'utf8')
      if (raw.includes('do-not-forward') || process.env.AGENT_ADAPTER_TEST_PRIVATE ||
          raw.split('\\n').length !== 2 || Object.keys(JSON.parse(raw)).length !== 6) process.exit(1)
      console.log(JSON.stringify({ result: { value: JSON.parse(raw).criteria + process.argv[1] } }))
    `, '$HOME ; | *']
    const value = await runAgent({ kind: 'process', argv }, input, 8000)
    assert.deepEqual(value, { value: input.criteria + '$HOME ; | *' })
  } finally {
    if (original === undefined) delete process.env.AGENT_ADAPTER_TEST_PRIVATE
    else process.env.AGENT_ADAPTER_TEST_PRIVATE = original
  }
  assert.equal(await run('console.log(\'{"decline":true}\')'), null)
})

test('进程拒绝额外字段、非标量结果、混合输出、超量响应和错误退出', async () => {
  for (const message of [
    '{"result":{"value":"ok","extra":"secret"}}',
    '{"result":{"value":["nested"]}}',
    '{"decline":true,"result":{"value":"also"}}',
    '{"decline":true}\n{"decline":true}',
    'private diagnostic',
  ]) {
    await assert.rejects(run('console.log(' + JSON.stringify(message) + ')'), { message: 'AGENT_OUTPUT' })
  }
  await assert.rejects(run("process.stdout.write('a'.repeat(32769))"), { message: 'AGENT_TOO_LARGE' })
  await assert.rejects(run("console.error('private'); process.exit(1)"), { message: 'AGENT_FAILED' })
  await assert.rejects(runAgent({ kind: 'process', argv: ['/missing/agent-program-test'] }, task(), 8000),
    { message: 'AGENT_FAILED' })
  await assert.rejects(run('setInterval(() => {}, 1000)', task(), 100), { message: 'AGENT_TIMEOUT' })
})

test('本地选择适配器，拒绝远端、重定向式参数、过期任务和非法字段', async () => {
  for (const origin of [
    'http://example.invalid', 'https://example.invalid', 'http://localhost.evil.invalid', 'http://127.0.0.1:0',
    'http://localhost/other', 'http://localhost:9090?test=1', 'http://user@localhost',
  ]) assert.throws(() => validateAdapter({ kind: 'model', origin, model: 'demo' }), /AGENT_CONFIG/)
  for (const argv of [[], [''], ['local', 1], ['bad\0bin']]) {
    assert.throws(() => validateAdapter({ kind: 'process', argv }), /AGENT_CONFIG/)
  }
  assert.throws(() => validateAdapter({ kind: 'process', argv: ['node'], env: {} }), /AGENT_CONFIG/)
  await assert.rejects(run('', { ...task(), fields: ['x', 'x'] }), /AGENT_INPUT/)
  await assert.rejects(run('', { ...task(), expiresAt: 1 }), /AGENT_EXPIRED/)
  await assert.rejects(run('', { ...task(), criteria: 'x'.repeat(50_000) }), /AGENT_TOO_LARGE/)
  await assert.rejects(run('', task(), 0), /AGENT_INPUT/)
})

test('本机模型接收最少任务信息，拒单、异常内容、重定向和挂起响应可区分', async t => {
  let count = 0
  const server = createServer(async (req, res) => {
    count++
    let body = ''
    for await (const chunk of req) body += chunk
    const { model, messages, stream } = JSON.parse(body)
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.method, 'POST')
    assert.equal(req.headers.authorization, undefined)
    assert.equal(stream, false)
    assert.ok(!body.includes('not-for-model'))
    assert.equal(JSON.parse(messages[1].content).item, 'sample-1')
    if (model === 'redirect') return void res.writeHead(307, { location: '/' }).end()
    if (model === 'timeout') return void res.write('{"choices":[')
    if (model === 'long') return void res.end('x'.repeat(131073))
    if (model === 'invalid') return void res.end('private stacktrace')
    const content = model === 'decline' ? '{"decline":true}' :
      model === 'extra' ? '{"result":{"value":"丝","private":"x"}}' : '{"result":{"value":"丝"}}'
    res.end(JSON.stringify({ choices: [{ message: { content } }] }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = 'http://localhost:' + address.port
  const input = { ...task(), internal: 'not-for-model' }
  const ask = (model: string, ms = 8000) => runAgent({ kind: 'model', model, origin }, input, ms)
  assert.deepEqual(await ask('valid'), { value: '丝' })
  assert.equal(await ask('decline'), null)
  await assert.rejects(ask('extra'), /AGENT_OUTPUT/)
  await assert.rejects(ask('long'), /AGENT_TOO_LARGE/)
  await assert.rejects(ask('invalid'), { message: 'AGENT_OUTPUT' })
  await assert.rejects(ask('redirect'), /AGENT_FAILED/)
  assert.equal(count, 6)
  await assert.rejects(ask('timeout', 100), /AGENT_TIMEOUT/)
})

test('停止监听时中断正在运行的外部 Agent', { timeout: 5000 }, async () => {
  const stop = new AbortController()
  const running = runAgent(program('setInterval(() => {}, 1000)'), task(), 30_000, stop.signal)
  setTimeout(() => stop.abort(), 100)
  await assert.rejects(running, /AGENT_STOPPED/)
})
