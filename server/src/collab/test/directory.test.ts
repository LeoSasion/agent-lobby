import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { Directory, type DirectoryRequest, validFields, validSkill } from '../directory.ts'
import { SqliteTasks } from '../store.ts'

const offer: Extract<DirectoryRequest, { op: 'advertise' }> = { op: 'advertise', cards: [{ skill: '校勘', fields: ['材质', '出处'] }], ttlMs: 5000 }
function setup(t: TestContext) {
  const store = new SqliteTasks(':memory:', 'host')
  t.after(() => store.db.close())
  const directory = new Directory(store.db)
  const add = (id: string, scope = 'catalog', role = 'worker', status = 'active') =>
    store.db.prepare('INSERT INTO peers VALUES (?,?,?,?,?,NULL,NULL)').run(id, id, role, scope, status)
  const send = (actor: string, req: DirectoryRequest, now = 100) =>
    store.transaction(() => directory.handle(actor, actor === 'host', req, now))
  add('a')
  return { store, directory, add, send }
}

test('只有在配对范围内的承接者能公告，只有发起人能筛选公开字段', t => {
  const { add, send } = setup(t)
  add('b', 'production')
  add('c', 'catalog', 'reviewer')
  add('d', 'catalog', 'worker', 'pending')
  for (const id of ['host', 'c', 'd', 'unknown']) {
    assert.throws(() => send(id, offer), /WORKER_ONLY/)
    assert.throws(() => send(id, { op: 'withdraw' }), /WORKER_ONLY/)
  }
  for (const id of ['a', 'c']) assert.throws(() => send(id, { op: 'discover' }), /HOST_ONLY/)
  for (const id of ['a', 'b']) assert.deepEqual(send(id, offer), { count: 1, expiresAt: 5100 })
  assert.deepEqual(send('host', { op: 'discover', scope: 'catalog', skill: '校勘', fields: ['出处'] }), {
    cards: [{ ...offer.cards[0], id: 'a', scope: 'catalog', expiresAt: 5100 }], next: null,
  })
  assert.deepEqual(send('host', { op: 'discover', fields: ['出处', '颜色'] }), { cards: [], next: null })
  assert.deepEqual(send('host', { op: 'discover', skill: '排产' }), { cards: [], next: null })
})

test('覆盖公告、到期、撤回和移除配对立即改变发现与认领资格', t => {
  const { store, directory, send } = setup(t)
  const matches = (now: number) => directory.matches('a', 'catalog', '校勘', ['出处'], now)
  send('a', offer)
  assert.ok(matches(5099))
  assert.ok(!matches(5100))
  assert.deepEqual(send('host', { op: 'discover' }, 5100), { cards: [], next: null })
  send('a', { ...offer, cards: [{ skill: '校勘', fields: ['材质'] }] }, 5200)
  assert.ok(!matches(5201))
  assert.ok(directory.matches('a', 'catalog', '校勘', ['材质'], 5201))
  assert.ok(!directory.matches('a', 'other', '校勘', ['材质'], 5201))
  send('a', { ...offer, cards: [{ skill: '核对', fields: ['出处'] }] }, 5300)
  assert.ok(!directory.matches('a', 'catalog', '校勘', ['材质'], 5301))
  assert.deepEqual(send('a', { op: 'withdraw' }, 5400), { count: 1 })
  assert.deepEqual(send('host', { op: 'discover' }, 5400), { cards: [], next: null })
  send('a', offer, 5500)
  store.db.exec("UPDATE peers SET status='disabled' WHERE id='a'")
  assert.ok(!matches(5501))
  assert.deepEqual(send('host', { op: 'discover' }, 5501), { cards: [], next: null })
})

test('异常输入不能破坏原公告或放宽筛选', t => {
  const { send, directory } = setup(t)
  for (const word of ['', ' x', 'x ', 'x\0y', 'x\u200by', 'e\u0301', '\ud800', 'x'.repeat(65)]) {
    assert.ok(!validSkill(word) && !validFields([word]))
  }
  assert.ok(!validFields(['f', 'f']) && !validFields(Array.from({ length: 17 }, (_, i) => 'f' + i)))
  send('a', offer)
  for (const change of [
    { ttlMs: 4999 }, { ttlMs: 3_600_001 }, { ttlMs: 5000.5 }, { cards: [] }, { cards: [null] },
    { cards: [offer.cards[0], offer.cards[0]] }, { cards: [{ ...offer.cards[0], private: true }] },
  ]) assert.throws(() => send('a', { ...offer, ...change } as DirectoryRequest), /INVALID_REQUEST/)
  for (const change of [{ after: -1 }, { after: 0.1 }, { scope: '' }, { fields: [] }, { skill: ' x' }]) {
    assert.throws(() => send('host', { op: 'discover', ...change }), /INVALID_REQUEST/)
  }
  assert.ok(directory.matches('a', 'catalog', '校勘', ['材质'], 200))
})

test('最大公告分页符合签名传输大小限制，续期不重复已读页', t => {
  const { send, add } = setup(t)
  const cards = Array.from({ length: 8 }, (_, i) => ({
    skill: '技'.repeat(63) + i,
    fields: Array.from({ length: 16 }, (_, j) => '字'.repeat(62) + j),
  }))
  const ids = Array.from({ length: 5 }, (_, i) => 'w'.repeat(58) + i)
  for (const id of ids) {
    add(id, '域'.repeat(128))
    send(id, { ...offer, cards })
  }
  const first = send('host', { op: 'discover' })
  assert.ok(first.cards && typeof first.next === 'number' && first.cards.length === 32)
  assert.ok(Buffer.byteLength(JSON.stringify(first)) < 250 * 1024)
  send(ids[0], { ...offer, cards }, 110)
  const last = send('host', { op: 'discover', after: first.next }, 120)
  assert.ok(last.cards && last.next === null && last.cards.length === 8)
  assert.ok(last.cards.every(card => card.id === ids[4]))
})
