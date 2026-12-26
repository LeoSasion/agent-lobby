// 纯内存演示。每条书目分别认领、交付、复核，项目总进度仅在验收后增加。
const Demo = (() => {
  // 仅收录 examples/books.sample.json 中允许交付的样本及其 ISBN 别名。
  const samples = [
    { isbn: '978-7-000-00001-8', aliases: ['9787000000018', '7000000015'],
      data: { title: '衣纹札记（虚构样本）', year: 2024, source: '样本目录 A-01' } },
    { isbn: '7-000-00004-X', aliases: ['700000004X', '9787000000049'],
      data: { title: '织物与衣缘（虚构样本）', year: 2025, source: '样本目录 A-04' } },
  ];
  const prefs = {};
  const tasks = [];
  const declined = new WeakMap();
  let current;

  function record(task, actor, text, ago = 0) {
    const time = new Date(Date.now() - ago * 1000).toTimeString().slice(0, 8);
    task.events.unshift({ time, actor, text });
  }

  function validFields(fields) {
    return Array.isArray(fields) && fields.length > 0 && new Set(fields).size === fields.length
      && fields.every(f => ['title', 'year', 'source'].includes(f));
  }

  function create({ title, isbn, fields, reviewer }) {
    if (typeof title !== 'string' || !title.trim() || typeof isbn !== 'string' || !isbn.trim()
        || !validFields(fields) || !['砚秋', '白露'].includes(reviewer)) return null;
    current = {
      id: String(14 + tasks.length).padStart(3, '0'),
      title: title.trim(), total: 1, done: 0, isbn: isbn.trim(),
      fields: [...fields], reviewer, worker: '', version: 1,
      state: 'waiting', result: null, events: [],
    };
    declined.set(current, new Set());
    record(current, '发起方', '发布任务，等待自主接单');
    tasks.unshift(current);
    return current;
  }

  function reset() {
    tasks.length = 0;
    Object.assign(prefs, { auto: true, source: false });
    const task = create({
      title: '服饰书目校勘', isbn: samples[0].isbn, fields: ['title', 'year'], reviewer: '砚秋',
    });
    Object.assign(task, { done: 14, total: 20, worker: '青简', state: 'claimed', events: [] });
    record(task, '寻微', '提交第 14 条书目的书名和年份', 122);
    record(task, '砚秋', '通过第 14 条书目的复核', 64);
    record(task, '发起方', '发布第 15 条书目，等待接单', 36);
    record(task, '青简', '自主认领第 15 条书目', 8);
  }

  function select(id) {
    const task = tasks.find(t => t.id === String(id));
    if (task) current = task;
    return task;
  }

  // 仅筛选新认领资格。调整自动接单策略不会中止已有认领。
  function match(task = current) {
    if (!validFields(task.fields)) return [];
    const canClaim = prefs.auto && (prefs.source || !task.fields.includes('source'));
    return (canClaim ? ['青简', '寻微'] : ['寻微']).filter(name => !declined.get(task)?.has(name));
  }

  function release(task, reason) {
    declined.get(task).add(task.worker);
    record(task, task.worker, reason + '，第 ' + (task.done + 1) + ' 条已回到任务池');
    Object.assign(task, { worker: '', state: 'waiting', version: task.version + 1, result: null });
  }

  const actions = {
    waiting: ['claim'],
    claimed: ['release', 'submit'],
    submitted: ['approve', 'return', 'dispute'],
    returned: ['resubmit'],
  };

  function act(action) {
    const task = current;
    if (!actions[task.state]?.includes(action)) return '当前状态无法执行此操作';
    const item = '第 ' + (task.done + 1) + ' 条书目';
    switch (action) {
      case 'claim': {
        const [worker] = match(task);
        if (!worker) return '暂时没有符合条件的接单方';
        Object.assign(task, { worker, state: 'claimed' });
        record(task, worker, '自主认领' + item);
        break;
      }
      case 'release':
        release(task, '主动退出');
        break;
      case 'submit':
      case 'resubmit': {
        const code = task.isbn.replace(/[ -]/g, '').toUpperCase();
        const sample = samples.find(s => s.aliases.includes(code));
        if (!sample) {
          release(task, '拒绝交付');
          return '没有可授权交付的记录，任务已回到任务池';
        }
        task.result = Object.fromEntries(task.fields.map(f => [f, sample.data[f]]));
        task.state = 'submitted';
        record(task, task.worker, (action === 'submit' ? '提交' : '手动补正并重新提交') + item);
        break;
      }
      case 'return':
        task.state = 'returned';
        record(task, task.reviewer, '退回' + item + '，等待原承接方补正');
        break;
      case 'dispute':
        task.state = 'disputed';
        record(task, task.reviewer, '对' + item + '发起争议，暂停验收');
        break;
      case 'approve':
        task.done++;
        record(task, task.reviewer, '通过' + item + '的复核');
        if (task.done === task.total) {
          task.state = 'approved';
        } else {
          // 下一条有独立的版本号与拒单记录。演示轮换两条虚构样本。
          Object.assign(task, {
            isbn: samples[task.done % samples.length].isbn, version: 1,
            worker: '', state: 'waiting', result: null,
          });
          declined.get(task).clear();
          record(task, '发起方', '发布第 ' + (task.done + 1) + ' 条书目，等待接单');
        }
        break;
    }
    return '';
  }

  reset();
  return { reset, tasks, prefs, match, select, create, act, get current() { return current; } };
})();
