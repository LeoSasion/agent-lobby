// 固定规则、同机多进程演示。主进程用 IPC 给每个节点装入自己的虚构目录并取得端口。
// 校勘请求与回答走回环 HTTP。控制者和出处映射由演示名册提供，未验证现实身份。
import { pathToFileURL } from 'node:url'
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'

type Field = '材质' | '工艺'
export type Job = { id: string, field: Field }
type Entry = { field: Field, source: string, value: string }
export type Agent = {
  name: string
  controller: string
  skills: Field[]
  allowed: string[]
  records: Record<string, Entry>
}
type Answer = { id: string } & (
  | { value: string, source: string }
  | { declined: '能力不符' | '未授权' | '无记录' }
)
type Reply = {
  name: string, controller: string, pid?: number, answers: Answer[], error?: '超时' | '离线'
}

export function decide(local: Agent, jobs: Job[]): Answer[] {
  return jobs.map(({ id, field }): Answer => {
    if (!local.skills.includes(field)) return { id, declined: '能力不符' }
    if (!local.allowed.includes(id)) return { id, declined: '未授权' }
    const row = local.records[id]
    if (!Object.hasOwn(local.records, id) || row.field !== field
      || !row.source.trim() || !row.value.trim()) return { id, declined: '无记录' }
    return { id, source: row.source, value: row.value }
  })
}

// 两条证据必须同时来自不同控制者、不同原始出处。同一原件的镜像不能补足门槛。
// 任何冲突均移交复核，不按票数掩盖分歧。
export function aggregate(job: Job, replies: Reply[]) {
  const votes = replies.flatMap(reply => {
    const a = reply.answers.find(x => x.id === job.id)
    if (reply.error || !reply.controller.trim() || !a || !('value' in a)) return []
    return [{ controller: reply.controller, source: a.source, value: a.value }]
  })
  const controllers = new Set(votes.map(v => v.controller)).size
  const sources = new Set(votes.map(v => v.source)).size
  const values = new Set(votes.map(v => v.value))
  const summary = { ...job, controllers, sources }
  if (values.size > 1) return { ...summary, status: '待复核', reason: '记录冲突' }
  if (controllers < 2 || sources < 2) return { ...summary, status: '待复核', reason: '独立证据不足' }
  return { ...summary, status: '候选建议', value: votes[0].value }
}

// 只有启动为子进程时才监听。只接受当前轮随机路径上的小型校勘请求。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.send) {
  process.once('disconnect', () => process.exit(0))
  setTimeout(() => process.exit(1), 10_000).unref()
  process.once('message', ({ local, path }: { local: Agent, path: string }) => {
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST' || req.url !== path) {
        res.writeHead(404).end()
        return
      }
      try {
        let body = ''
        for await (const chunk of req.setEncoding('utf8')) {
          body += chunk
          if (body.length > 8192) throw new Error('too large')
        }
        const jobs: Job[] = JSON.parse(body)
        if (!Array.isArray(jobs) || jobs.length > 32) throw new Error('invalid jobs')
        const payload = JSON.stringify(decide(local, jobs))
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(payload)
      } catch {
        res.writeHead(400).end()
      }
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address && typeof address !== 'string') process.send?.(address.port)
    })
  })
}

async function invite(local: Agent, jobs: Job[], timeoutMs: number): Promise<Reply> {
  const child = fork(new URL(import.meta.url), [], { execArgv: ['--experimental-strip-types'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const node = { name: local.name, controller: local.controller, pid: child.pid }
  const deadline = AbortSignal.timeout(timeoutMs)
  const stopped = new AbortController()
  child.once('exit', () => stopped.abort())
  child.once('error', () => stopped.abort())
  const signal = AbortSignal.any([deadline, stopped.signal])
  try {
    const path = '/observe/' + randomUUID()
    const ready = once(child, 'message', { signal })
    child.send({ local, path }, error => { if (error) stopped.abort() })
    const [port] = await ready
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid port')
    const response = await fetch('http://127.0.0.1:' + port + path, {
      signal, method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(jobs),
    })
    if (!response.ok) throw new Error('request rejected')
    const answers = await response.json() as Answer[]
    return { ...node, answers }
  } catch {
    return { ...node, answers: [], error: deadline.aborted ? '超时' : '离线' }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
}

export async function runRound(agents: Agent[], jobs: Job[], timeoutMs = 3_000) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 9_000) throw new Error('无效时限')
  if (jobs.length > 32 || new Set(jobs.map(j => j.id)).size !== jobs.length) throw new Error('条目超限或重复')
  const replies = await Promise.all(agents.map(agent => invite(agent, jobs, timeoutMs)))
  return { replies, conclusions: jobs.map(job => aggregate(job, replies)) }
}
