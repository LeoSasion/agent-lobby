import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

// 每个测试单独加载浏览器中的同一份脚本。
const source = readFileSync(new URL('./model.js', import.meta.url), 'utf8');
const model = () => vm.runInNewContext(source + '\nDemo');
const task = {title:'样本检索', reviewer:'白露', fields:['source'], isbn:'7-000-00004-X'};

test('退出、重新认领、退回和补正均不增加验收进度', () => {
  const d = model();
  const t = d.current;
  assert.ok(d.act('claim'));
  assert.equal(t.worker,'青简');
  assert.equal(d.act('release'),'');
  assert.equal(t.version,2);
  assert.ok(d.act('submit'));
  assert.equal(d.act('claim'),'');
  assert.equal(t.worker,'寻微');
  assert.equal(d.act('submit'),'');
  assert.deepEqual(Object.keys(t.result),['title','year']);
  assert.ok(d.act('release'));
  assert.equal(d.act('return'),'');
  assert.ok(d.act('approve'));
  assert.equal(d.act('resubmit'),'');
  assert.equal(t.done,14);
  assert.equal(d.act('approve'),'');
  assert.equal(t.done,15);
  assert.equal(t.state,'waiting');
  assert.equal(t.result,null);
  assert.ok(d.act('approve'));
});

test('字段与接单偏好影响后续认领，仅交付所需字段', () => {
  const d = model();
  assert.deepEqual([...d.match(task)],['寻微']);
  d.prefs.source = true;
  assert.deepEqual([...d.match(task)],['青简','寻微']);
  d.prefs.auto = false;
  const t = d.create(task);
  assert.equal(d.act('claim'),'');
  assert.equal(t.worker,'寻微');
  assert.equal(d.act('submit'),'');
  assert.deepEqual(Object.keys(t.result),['source']);
  assert.equal(t.result.source,'样本目录 A-04');
  assert.equal(d.act('approve'),'');
  assert.equal(t.state,'approved');
  assert.equal(t.done,1);
  assert.ok(d.act('approve'));
  assert.equal(d.select('014').done,14);
});

test('未授权样本不交付，候选用尽后保持待接单', () => {
  const d = model();
  const t = d.create({...task, isbn:'9787000000025', fields:['title']});
  for (const n of ['青简','寻微']) {
    assert.equal(d.act('claim'),'');
    assert.equal(t.worker,n);
    assert.ok(d.act('submit'));
    assert.equal(t.state,'waiting');
    assert.equal(t.result,null);
  }
  assert.ok(d.act('claim'));
  assert.equal(t.worker,'');
  assert.equal(t.done,0);
});

test('争议暂停验收，重置恢复原批次', () => {
  const d = model();
  d.create(task);
  for (const op of ['claim','submit','dispute']) assert.equal(d.act(op),'');
  assert.ok(d.act('approve'));
  assert.equal(d.current.state,'disputed');
  assert.equal(d.current.done,0);
  d.reset();
  assert.equal(d.tasks.length,1);
  assert.equal(d.current.done,14);
});

test('全部条目通过后不再创建下一条', () => {
  const d = model();
  const t = d.current;
  for (let i=14;i<20;i++) {
    if (i>14) assert.equal(d.act('claim'),'');
    assert.equal(d.act('submit'),'');
    assert.equal(d.act('approve'),'');
    assert.equal(t.done,i+1);
  }
  assert.equal(t.state,'approved');
  assert.ok(d.act('claim'));
});
