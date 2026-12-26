import { pathToFileURL } from 'node:url'
import { baseline, evaluate, learn, trial, type Sample } from '../evolution.ts'

// 模拟三个目录的不同字段。纠错集、评估集与试用回执各自独立。
// 当前仅为可复现实验，数据和评分逻辑同属一个进程，不能证明真实盲测效果。
const corrections: Sample[] = [
  { schema: 'B', data: { 质料: '丝' }, expected: '丝' },
  { schema: 'B', data: { 质料: '麻' }, expected: '麻' },
  { schema: 'C', data: { 材料: '棉' }, expected: '棉' },
  { schema: 'C', data: { 材料: '毛' }, expected: '毛' },
]
export const holdout: Sample[] = [
  { schema: 'A', data: { 材质: '麻' }, expected: '麻' },
  { schema: 'A', data: { 材质: '毛' }, expected: '毛' },
  { schema: 'B', data: { 质料: '棉' }, expected: '棉' },
  { schema: 'B', data: { 质料: '毛' }, expected: '毛' },
  { schema: 'C', data: { 材料: '丝' }, expected: '丝' },
  { schema: 'C', data: { 材料: '麻', 面料: '混纺' }, expected: '麻' },
]
export const candidate = learn(baseline, corrections)
export const regression: Sample[] = [
  { schema: 'B', data: { 质料: '复合', 材质: '丝' }, expected: '丝' },
]
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log('Agents-Web6 · 本地策略试验｜没有替换生产策略')
  console.log({ baseline, candidate, evaluation: evaluate(baseline, candidate, holdout) })
  console.log('扩大取值权限的候选', evaluate(baseline, {...candidate, C: '内部备注'}, holdout))
  console.log('引入冲突字段后', trial(baseline, candidate, holdout, regression))
}
