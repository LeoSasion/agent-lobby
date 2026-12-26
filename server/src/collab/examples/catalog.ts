import assert from 'node:assert/strict'
import { TaskKernel, type Receipt, type Terms } from '../core.ts'

// 博衣考演练。以下编号、证据和主体均为虚构，不连接馆方或生产台账。
// 三位 Agent 的决策由脚本模拟。实际系统由各自的宿主验证授权、限制出站内容。
const now = Date.UTC(2026, 11, 20)
const kernel = new TaskKernel({
  editor: 'publisher', cataloguer: 'researcher', verifier: 'auditor',
}, () => now)
const receipts: Receipt[] = []
for (let i = 1; i <= 20; i++) {
  const item = 'demo/' + String(i).padStart(2, '0')
  const terms: Terms = {
    item, version: 1, requester: 'editor', worker: 'cataloguer', reviewer: 'verifier',
    fields: ['accession', 'source', 'rights'],
    criteria: '馆号与独立清单一致，附出处。权利不明时标为未知。', expiresAt: now + 86_400_000,
  }
  const offer = kernel.open('editor', item + '/offer', terms)
  const active = kernel.act('cataloguer', item + '/accept', offer, { type: 'accept' })
  const submission = kernel.act('cataloguer', item + '/submit', active, {
    type: 'submit', result: {
      accession: 'DEMO-' + i, source: 'https://museum.invalid/' + i, rights: '未知',
    },
  })
  const result = kernel.readResult('verifier', submission)
  // 模拟独立核对发现最后两条馆号冲突。内核本身不判断事实真伪。
  const listed = i <= 18 ? 'DEMO-' + i : 'OTHER-' + i
  const digest = submission.digest!
  receipts.push(kernel.act('verifier', item + '/review', submission,
    result.accession === listed && result.source === 'https://museum.invalid/' + i && result.rights === '未知'
      ? { type: 'approve', digest }
      : { type: 'dispute', digest, reason: '模拟清单与交付馆号不一致，待复核' }))
}
const approved = receipts.filter(r => r.status === 'approved').length
const disputed = receipts.filter(r => r.status === 'disputed').map(r => r.item)
assert.equal(approved, 18)
assert.deepEqual(disputed, ['demo/19', 'demo/20'])
console.log({ total: receipts.length, approved, disputed: disputed.length, pending: disputed })
