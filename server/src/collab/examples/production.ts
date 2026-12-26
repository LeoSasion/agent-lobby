// 所有数据都是虚构的。这里演示跨方收集可行条件，不连接工厂或发出订单。
import { pathToFileURL } from 'node:url';
import { TaskKernel, type Terms } from '../core.ts';

type Fabric = { kits: number; arrivalDay: number };
type Capacity = { cutoffDay: number; byDay10: number; byDay14: number };
type Lot = { day: number; units: number };
type Outcome =
  | { status: 'blocked'; reason: string }
  | { status: 'feasible'; lots: Lot[] }
  | { status: 'decision_required'; lots: Lot[]; shortfall: number };

// 本地业务规则。产能按累计值报告，不可把两个时间点相加。
export function reconcile(units: number, fabric: Fabric, capacity: Capacity): Outcome {
  const { kits, arrivalDay } = fabric;
  const { cutoffDay, byDay10, byDay14 } = capacity;
  const values = [units, kits, arrivalDay, cutoffDay, byDay10, byDay14];
  if (!values.every(n => Number.isSafeInteger(n) && n >= 0) || !units ||
      byDay14 < byDay10 || cutoffDay > 10) {
    throw new Error('数量或日期不符合排产约定');
  }
  if (arrivalDay > cutoffDay) return {status: 'blocked', reason: '到料时间晚于工厂要求，须重新询期'};
  if (kits < units || byDay14 < units) return {status: 'blocked', reason: '面料或总产能不足，须补充供方'};
  if (byDay10 >= units) return {status: 'feasible', lots: [{day: 10, units}]};
  const shortfall = units - byDay10;
  return {
    status: 'decision_required',
    lots: [{day: 10, units: byDay10}, {day: 14, units: shortfall}].filter(l => l.units > 0),
    shortfall,
  };
}

export function runProduction() {
  const clock = () => Date.parse('2026-12-20T00:00:00Z');
  const k = new TaskKernel({ buyer: '品牌方', mill: '面料商', factory: '工厂' }, clock);
  // 真实节点应在各自本地执行查询与披露检查。示例仅构造已获准返回的字段。
  const fabric: Fabric = { kits: 120, arrivalDay: 3 };
  const capacity: Capacity = { cutoffDay: 3, byDay10: 80, byDay14: 120 };
  const common = {version: 1, requester: 'buyer', reviewer: 'buyer', independent: false,
                  expiresAt: clock() + 24 * 60 * 60 * 1000};
  const requests: [Terms, Fabric | Capacity][] = [
    [{...common, item: 'batch/fabric', worker: 'mill', fields: ['kits', 'arrivalDay'],
      criteria: '报告可供套数及最迟到料日，单位为整套和相对天数'}, fabric],
    [{...common, item: 'batch/capacity', worker: 'factory', fields: ['cutoffDay', 'byDay10', 'byDay14'],
      criteria: '报告齐料期限及第 10 天和第 14 天的累计产能，单位为天和件'}, capacity],
  ];
  const submitted = requests.map(([terms, result]) => {
    const offer = k.open('buyer', terms.item + ':open', terms);
    const active = k.act(terms.worker, terms.item + ':accept', offer, {type: 'accept'});
    return k.act(terms.worker, terms.item + ':submit', active, {type: 'submit', result});
  });
  const supply = k.readResult('buyer', submitted[0]);
  const schedule = k.readResult('buyer', submitted[1]);
  const plan = reconcile(120, supply as Fabric, schedule as Capacity);
  // 只验收询期数据的格式与完整性。档期是否真实、是否接受延期另行决定。
  const receipts = submitted.map(r =>
    k.act('buyer', r.item + ':approve', r, {type: 'approve', digest: r.digest!}));
  return { receipts, plan };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {receipts, plan} = runProduction();
  console.log('Agents-Web6 · 联合排产演示｜目标为第 10 天交齐 120 件');
  for (const r of receipts) console.log('询期回执', r.item, r.status, r.digest?.slice(0, 12));
  if (plan.status === 'decision_required') {
    console.log('待品牌方决定｜第 10 天缺 ' + plan.shortfall + ' 件。建议分批交货');
    console.table(plan.lots);
  } else console.log(plan);
  console.log('仅供决策。未锁定产能，未下单，未付款。');
}
