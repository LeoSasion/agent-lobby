import { pathToFileURL } from 'node:url'
import { runRound, type Agent, type Job } from '../mesh.ts'

// 虚构目录。02 的两份记录都摘自同一份图录，不能算成两个独立来源。
export const jobs: Job[] = [
  { id: '01', field: '材质' }, { id: '02', field: '材质' },
  { id: '03', field: '材质' }, { id: '04', field: '工艺' },
]
export const agents: Agent[] = [
  {
    name: '甲', controller: '甲馆', skills: ['材质'], allowed: ['01', '02', '03'],
    records: {
      '01': { field: '材质', source: '甲馆卡片01', value: '丝' },
      '02': { field: '材质', source: '共享图录02', value: '麻' },
      '03': { field: '材质', source: '甲馆卡片03', value: '棉' },
    },
  },
  {
    name: '乙', controller: '乙社', skills: ['材质'], allowed: ['01', '02', '03'],
    records: {
      '01': { field: '材质', source: '乙社笔记01', value: '丝' },
      '02': { field: '材质', source: '共享图录02', value: '麻' },
      '03': { field: '材质', source: '乙社笔记03', value: '麻' },
    },
  },
  {
    name: '丙', controller: '丙工作室', skills: ['工艺'], allowed: ['04'],
    records: { '04': { field: '工艺', source: '丙工作室记录04', value: '刺绣' } },
  },
]

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { replies, conclusions } = await runRound(agents, jobs)
  for (const { name, pid, answers, error } of replies) {
    const messages = answers.map(a => a.id + ' ' + ('declined' in a ? '拒绝（' + a.declined + '）' : a.value + ' / ' + a.source))
    console.log(name + '（进程 ' + pid + '）', error ?? messages.join('，'))
  }
  console.table(conclusions)
  console.log('本轮仅生成建议，未修改目录。')
}
