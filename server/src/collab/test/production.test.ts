import test from 'node:test';
import assert from 'node:assert/strict';
import {reconcile, runProduction} from '../examples/production.ts';

const fabric = {kits: 120, arrivalDay: 3};
const capacity = {cutoffDay: 3, byDay10: 80, byDay14: 120};

test('两条询期结果可通过验收，延期仍需本人决定', () => {
  const { receipts, plan } = runProduction();
  assert.deepEqual(receipts.map(r => r.status), ['approved', 'approved']);
  assert.deepEqual(plan, {status: 'decision_required', shortfall: 40,
    lots: [{day: 10, units: 80}, {day: 14, units: 40}]});
});

test('到料晚一天，不能沿用有条件的排期', () => {
  assert.equal(reconcile(120, {...fabric, arrivalDay: 4}, capacity).status, 'blocked');
});

test('累计产能不可重复计算，面料也必须足量', () => {
  assert.equal(reconcile(120, fabric, {...capacity, byDay14: 119}).status, 'blocked');
  assert.equal(reconcile(120, {...fabric, kits: 119}, capacity).status, 'blocked');
});

test('按期可交时只给一批，首批为零时也不造假交期', () => {
  assert.deepEqual(reconcile(80, fabric, capacity), {status: 'feasible', lots: [{day: 10, units: 80}]});
  assert.deepEqual(reconcile(120, fabric, {...capacity, byDay10: 0}),
    {status: 'decision_required', shortfall: 120, lots: [{day: 14, units: 120}]});
});

test('拒绝不合法的数量与递减的累计产能', () => {
  for (const n of [0, -1, NaN, 1.5, Infinity]) assert.throws(() => reconcile(n, fabric, capacity));
  assert.throws(() => reconcile(120, fabric, {...capacity, byDay10: 121}));
});
