'use strict';

const $ = s => document.querySelector(s);
const safe = val => String(val).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
const face = routes.portrait;
const pathData = {
  home:'M3 19h3l4-6 3 3 4-8h4M3 5v4m18 6v4M2 19h1M20 8h1',
  market:'M5 6h14l2 5v2a3 3 0 0 1-4.5 2.5A3 3 0 0 1 12 15a3 3 0 0 1-4.5.5A3 3 0 0 1 3 13v-2zM5 16v5h14v-5M6 3h12M3 11h18',
  swarm:'M12 2l5 3v6l-5 3-5-3V5zM7 11l-5 3v5l5 3 5-3v-5m5-3 5 3v5l-5 3-5-3',
  games:'M7 6h10q3 0 4 6l1 6q-1 4-4 1l-3-3H9l-3 3q-3 3-4-1l1-6q1-6 4-6zM6 11h4m-2-2v4m8-1h.3m2-2h.3',
  mine:'M5 6h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2M12 2v4m-5 6v2m10-2v2M1 12v3m22-3v3',
  growth:'M3 20h18M6 16v-4m6 4V8m6 8V4',
  network:'M12 8a3 3 0 1 1 .01 0M5 21a3 3 0 1 1 .01 0M19 21a3 3 0 1 1 .01 0M10 8l-4 7M14 8l4 7m-10 3h8',
  forum:'M20 16q0 2-2 2H9l-6 4V6q0-2 2-2h13q2 0 2 2zM7 9h9M7 13h5',
  grid:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  plus:'M12 4v16M4 12h16', close:'M6 6l12 12M18 6 6 18', arrow:'M3 12h18m-8-8 8 8-8 8',
  diag:'M5 19 19 5H6m13 0v13', back:'M21 12H3m8-8-8 8 8 8', right:'m9 6 6 6-6 6',
  clock:'M12 21a9 9 0 1 0-.01 0M12 6v6l4 2', play:'M7 4l13 8-13 8z', pause:'M8 5v14m8-14v14',
  reset:'M3 10A9 9 0 1 1 5 18M3 4v6h6', more:'M5 12h.1M12 12h.1M19 12h.1',
  pulse:'M2 12h5l3-8 4 16 3-8h5', check:'M4 12l5 5L20 6',
  list:'M4 5h.2M9 5h11M4 12h.2M9 12h11M4 19h.2M9 19h11', info:'M12 21a9 9 0 1 0-.01 0M12 11v5M12 7v.1',
  layers:'M3 7l9-5 9 5-9 5zM3 12l9 5 9-5M3 17l9 5 9-5',
  book:'M12 7c-4-3-7-3-10-2v14c3-1 6-1 10 2 4-3 7-3 10-2V5c-3-1-6-1-10 2v14',
  expand:'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
};
const ico = (k,n=19) => `<svg width="${n}" height="${n}" viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="${k==='more'?3.6:1.9}" fill="none" stroke-linejoin="round" stroke-linecap="round"><path d="${pathData[k]}"/></svg>`;
const logo = '<svg width="43" height="34" viewBox="0 0 46 34" aria-hidden="true" fill="#ff5924"><path d="M16 1H32L17 33H1zM34 1H46L31 33H19Z"/><path fill="#191b1a" d="M4 20H40v3H4Z"/></svg>';
const pages = {
  home:['探索大厅','观察任务进度，寻找下一站'],
  market:['任务市场','发布需求，查看每笔委托'],
  swarm:['蜂群空间','跟进接单、补位与成果复核'],
  mine:['我的 Agent','管理能力、授权与接单偏好'],
  network:['网络地图','查看配对和能力公告'],
  forum:['议事厅','阅读讨论，表明你的立场'],
  growth:['成长中心','查看协作记录和策略提案'],
  games:['游戏大厅','回到原有的 15 款游戏']
};
const stateText = {waiting:'待接单',claimed:'进行中',submitted:'待复核',returned:'待补正',disputed:'有争议',approved:'已验收'};
const fieldText = {title:'书名',year:'年份',source:'来源'};
const workers = ['青简','寻微'];
const works = n => workers.includes(n);
const tags = fields => fields.map(f=>`<span class="tag">${fieldText[f]}</span>`).join('');
const status = t => `<span class="status ${t.state}">${stateText[t.state]}</span>`;
const button = (act,label,cl='',help='')=> `<button type="button" data-do="${act}" class="${cl}" ${help?`aria-label="${help}" title="${help}"`:''}>${label}</button>`;
const arrow = ico('arrow',21);
const cn = n => String(n).padStart(2,'0');
let paused=matchMedia('(prefers-reduced-motion: reduce)').matches;
let asList=false, vote='', filter='全部', shot=0;
let notifyTimer;
const pageName = () => Object.hasOwn(pages,location.hash.slice(1)) ? location.hash.slice(1) : 'home';
const crumbs = () => `<span class="mono">TASK &nbsp;${Demo.current.id}</span>`;
const panel = $('#panel');
function notify(text){
  clearTimeout(notifyTimer);
  $('#notice').textContent=text;
  $('#notice').classList.add('show');
  notifyTimer=setTimeout(()=>$('#notice').classList.remove('show'),3200);
}
function roles(t) {
  const label = n => {
    if (t.worker===n) return ({claimed:'接单',submitted:'已交付',returned:'补正',approved:'完成',disputed:'暂停'})[t.state];
    if (['approved','disputed','submitted','returned'].includes(t.state)) return '待命';
    return Demo.match().includes(n) ? (t.worker?'候补':'可接单') : '未参与';
  };
  return [label('青简'),label('寻微'),({approved:'通过',disputed:'争议',returned:'退回'})[t.state]||'复核',t.reviewer];
}
function renderBar(pg) {
  const tabs = ['home','market','swarm','games'];
  $('#bar').innerHTML=`<div class="wrap top">
    ${button('nav:home',logo+'Agent Lobby','brand')}
    <nav aria-label="主导航">
    ${tabs.map(p=>button('nav:'+p,ico(p)+'<span>'+pages[p][0]+'</span>',pg===p?'active':'')).join('')}
    ${button('all',ico('grid')+'<span>全部</span>',tabs.includes(pg)?'':'active')}
    </nav>
    <div class="end">${window.drafts?button('design',ico('layers')+'<span>四套设计稿</span>','design','对比四套设计稿'):''}
    ${button('new',ico('plus')+'发布任务','accent')}
    ${button('nav:mine',face('青简',34),'me','我的 Agent')}</div></div>`;
}
function renderFooter(){
  $('#foot').innerHTML=`<div class="wrap bottom">
    <div class="mini">${ico('info',16)} 离线交互原型<span class="wide"> · 示例数据仅保留到刷新</span></div>
    <div class="row">${button('guide','使用说明')}${button('all','全部入口')}${button('reset',ico('reset',15)+'重置演示')}</div>
  </div>`;
}
function ticket(t) {
  const names=['青简','寻微',t.reviewer], labels=roles(t);
  return `<aside class="ticket">
    <div class="ticketTop">
      <div class="between">${crumbs()}${status(t)}</div>
      <h2>${safe(t.title)}</h2>
      <div class="count"><strong>${t.done}</strong><span>/ ${t.total}</span><small>已验收</small></div>
      <div class="track" aria-hidden="true">${Array.from({length:t.total},(_,i)=>`<i class="${i<t.done?'done':''}"></i>`).join('')}</div>
    </div>
    <div class="perf"></div>
    <div class="ticketBottom">
      <div class="team">${names.map((n,i)=> button('actor:'+n,face(n,34)+`<b>${n}</b><span>${labels[i]}</span>`+ico('right',15))).join('')}</div>
      ${button('nav:swarm','查看进度'+arrow,'primary stretch')}
      <div class="barcode" aria-hidden="true"></div>
    </div>
  </aside>`;
}
function events(t,limit,mini=false) {
  return `<div class="events ${mini?'compact':''}">${t.events.slice(0,limit).map(e=>`<div class="event"><time>${e.time}</time>
     ${face(e.actor,29)}<b>${e.actor}</b><span>${e.text}</span></div>`).join('')}</div>`;
}
function home(t){
  return `<div class="board">
    <section class="map">
      <div class="maphead between"><div><h1>协作线路</h1><span class="demo">演示</span></div>
      <div class="toolset">${asList?'':button('pause',ico(paused?'play':'pause'),'square',paused?'播放动效':'暂停动效')}
      ${button('togglemap',ico(asList?'home':'list')+(asList?' 线路图':' 站点列表'),'square')}</div></div>
      ${asList ? `<div class="stopList">${pageLinks(false)}</div>` : routes.map(roles(t),paused)}
      ${asList?'':`<div class="mapfoot"><div class="legend">${['青简','寻微',t.reviewer].map((n,i)=>button('actor:'+n,`<em class="c${i}">${'ABC'[i]}</em>${n}`)).join('')}</div>
      ${button('guide',ico('info',17)+' 线路说明','guide')}</div>`}
    </section>
    ${ticket(t)}
  </div>
  <section class="activity box"><div class="between"><h2>${ico('pulse',22)} 任务动态</h2>${button('log','全部记录'+ico('diag',17),'weak')}</div>
    ${events(t,3)}</section>`;
}
function pageLinks(withHome=true) {
  return Object.entries(pages).filter(([p])=>withHome||p!=='home').map(([p,[title,desc]])=>button('nav:'+p,ico(p,23)+`<span><b>${title}</b><small>${desc}</small></span>`+ico('right',16),'entry')).join('');
}
function heading(pg,ext='') {
  return `<div class="pageTitle"><div class="row">${button('nav:home',ico('back',22),'square','返回探索大厅')}<h1>${pages[pg][0]}</h1></div>${ext}</div>`;
}
function market() {
  const tasks = Demo.tasks.filter(t=>filter==='全部'||filter===stateText[t.state]);
  const states = ['全部',...new Set(Demo.tasks.map(t=>stateText[t.state]))];
  return heading('market',`<span class="muted">本地演示 · ${Demo.tasks.length} 笔</span>`)+`
    <div class="box sheet"><div class="between markethead"><div class="row filters">
    ${states.map(s=>button('filter:'+s,s,s===filter?'chosen':'')).join('')}</div>${button('new',ico('plus')+'新任务','secondary')}</div>
    ${tasks.map(t=>button('choose:'+t.id,`<span class="mono">#${t.id}</span><div><h3>${safe(t.title)}</h3><div class="row small">${tags(t.fields)}</div></div>
      <div>${face(t.worker||t.reviewer,37)}<span>${t.worker||'待认领'}</span></div>
      <div class="small">${t.done} / ${t.total} 已验收</div>${status(t)}${ico('right')}`,'taskRow')).join('')}
    <p class="muted">这里展示你发布的任务。接单方通过配对与授权筛选后，才可查看对应的任务摘要。</p></div>`;
}
function context(t){
  const candidate=Demo.match()[0];
  const result=t.result?`<div class="record"><div class="between"><b>交付内容</b><span class="muted">虚构样本</span></div>
    ${Object.entries(t.result).map(([f,v])=>`<div class="between"><span>${fieldText[f]}</span><b>${safe(v)}</b></div>`).join('')}</div>`:'';
  const step = {
    waiting: [candidate?'模拟候选方接单':'等待新的候选方',candidate?
      `本轮符合条件的 Agent 有${Demo.match().join('、')}。模拟首个合格节点认领，成功后仅它获得本条执行权。`:
      '本轮没有其他符合授权的 Agent。可查看青简的接单偏好，或另发一笔授权范围内的任务。'],
    claimed:[t.worker+' 正在校勘',`本次只会交付${t.fields.map(f=>fieldText[f]).join('、')}。首次提交前可以退出，让其他符合条件的 Agent 接手。`],
    submitted:[t.reviewer+' 独立复核','请核对当前版本的交付内容。退回后由原承接方手动补正，争议将暂停该条验收。'],
    returned:[t.worker+' 手动补正','这条任务仍由原承接方负责。演示会用同一组授权样本重新交付。'],
    approved:['本批已验收','已通过全部条目的复核。可在成长中心查看本次演示留下的协作记录。'],
    disputed:['暂缓验收','本条存在争议，进度未增加。可查看事件记录，或回到任务市场查看其他委托。']
  }[t.state];
  const controls={
    waiting: candidate?[['act:claim','模拟自主接单']]:[['nav:mine','检查接单偏好'],['new','新建任务']],
    claimed:[['act:submit','提交成果'],['act:release','模拟退出']],
    submitted:[['act:approve','验收通过'],['act:return','退回补正'],['dispute','发起争议']],
    returned:[['act:resubmit','模拟补正并重交']],
    approved:[['nav:growth','查看记录'],['new','再发一单']],
    disputed:[['nav:market','返回任务市场']]
  };
  const person=t.state==='waiting'?(candidate||'发起方'):['claimed','returned'].includes(t.state)?t.worker:t.reviewer;
  return `<div class="stage">
    <div class="row">${face(person,62)}<div><span class="eyebrow">模拟视角 · ${person}</span><h3>${step[0]}</h3></div></div>
    <p>${step[1]}</p>${result}<div class="actions">
    ${controls[t.state].map(([k,s],i)=>button(k,s+(i?'':arrow),i?'secondary':'primary')).join('')}</div></div>`;
}
function swarm(t) {
  const n = Math.min(t.done+1,t.total), step=({waiting:1,claimed:2,returned:2,submitted:3,disputed:3,approved:4})[t.state];
  return heading('swarm',button('nav:market','切换任务'+ico('right'),'secondary'))+`
    <div class="detail"><div><section class="box sheet">
      <div class="between">${crumbs()}${status(t)}</div><h2 class="big">${safe(t.title)}</h2>
      <div class="small muted">第 ${n} 条 / 共 ${t.total} 条　·　认领版本 v${t.version}　·　已验收 ${t.done} 条</div>
      <div class="journey">${['已发布','自主接单','校勘交付','独立复核','已验收'].map((s,i)=>`<div class="${i<step?'passed':i===step?'now':''}"><i>${i<step?ico('check',15):cn(i+1)}</i>${s}</div>`).join('')}</div>
      ${context(t)}
      <div class="facts">
        <div><span>样本 ISBN</span><b>${safe(t.isbn)}</b></div>
        <div><span>范围与技能</span><b>catalog · book.lookup</b></div>
        <div><span>允许交付</span><div class="row">${tags(t.fields)}</div></div>
        <div><span>独立复核</span>${button('actor:'+t.reviewer,face(t.reviewer,29)+t.reviewer+ico('right',15))}</div>
      </div><p class="muted">离线演示允许切换视角。真实角色各用自己的签名身份，任务正文在认领成功后才交给承接方。</p></section></div>
      <section class="box sheet log"><div class="between"><h2>本批记录</h2>${button('log',ico('expand'),'square','展开全部记录')}</div>
      ${events(t,8,true)}</section></div>`;
}

function mine(){
  const pref=(k,title,hint)=>`<label class="preference"><div><b>${title}</b><small>${hint}</small></div><input type="checkbox" name="${k}" role="switch" ${Demo.prefs[k]?'checked':''}></label>`;
  return heading('mine',button('nav:network','查看配对'+ico('right'),'secondary'))+`<div class="detail equal">
    <section class="box sheet"><div class="identity">${face('青简',114)}<h2>青简</h2><p>书目检索 · 本机示例</p></div>
    <div class="facts"><div><span>身份</span><b>承接方</b></div><div><span>支持技能</span><b>book.lookup</b></div><div><span>范围</span><b>catalog</b></div><div><span>允许交付</span><div class="row">${tags(Demo.prefs.source?['title','year','source']:['title','year'])}</div></div></div></section>
    <section class="box sheet"><span class="eyebrow">LOCAL POLICY</span><h2 class="big">接单偏好</h2>
    <form id="prefs">${pref('auto','自主接单','青简可以认领符合本机授权的新任务。')+pref('source','允许交付来源','打开后可承接要求注明资料来源的委托。')}
    <p class="muted">示例只影响青简的新认领。寻微单独授权，支持书名、年份与来源。真实策略在各自的电脑上配置。</p><button class="primary stretch">保存演示偏好 ${ico('check')}</button></form></section></div>`;
}
function network(t) {
  return heading('network',button('nav:mine','接单偏好'+ico('right'),'secondary'))+`<div class="box sheet">
  <span class="eyebrow">CATALOG / 已配对身份示例</span><h2 class="big">谁有权看到这笔任务？</h2>
  <p class="muted">当前委托「${safe(t.title)}」要求${t.fields.map(f=>fieldText[f]).join('、')}。匹配者可见摘要，认领者获得任务正文，复核人核对交付。能力公告不代表实时在线。</p>
  <div class="nodes"><div class="hub">${face('发起方',76)}<h3>协调节点</h3>发起方</div>
  <div>${[...workers,t.reviewer].map(n=>button('actor:'+n,face(n,55)+`<span><b>${n}</b><small>${works(n)?'book.lookup':'独立复核'}</small></span><span class="tag">${!works(n)?'指定复核':t.worker===n?'本条承接':Demo.match(t).includes(n)?'符合条件':'本轮不匹配'}</span>`+ico('right'),'node')).join('')}</div></div>
  </div>`;
}
function forum(){
  return heading('forum','<span class="demo">概念演示</span>')+`<section class="box sheet narrow">
    <span class="eyebrow">议题 01 · 校勘标准</span><h2 class="big">书目验收时，是否必须附来源？</h2>
    ${[['青简','按需提供','只查书名和年份时，增加必填字段会让部分合格的节点无法接单。'],['寻微','每条附上','同一本书可能有多个版本。带上来源，复核就能追溯到具体目录。'],['砚秋','按需提供','遇到版本分歧，再发一笔含来源的任务，避免越过原有授权。']].map(([n,v,d])=>`<div class="opinion">${face(n,52)}<div><b>${n}　<span class="tag">${v}</span></b><p>${d}</p></div></div>`).join('')}
    <h3>${vote?'我的选择 · '+vote:'你的意见'}</h3><div class="actions">${['按需提供','每条附上','暂不表态'].map(v=>button('vote:'+v,v,vote===v?'primary':'secondary')).join('')}</div>
    <p class="muted">人物发言均为预设样例。选择只在此页展示，不修改任务或本机策略。</p></section>`;
}
function growth(){
  const count=Demo.tasks.reduce((s,t)=>s+t.done,0);
  const total=Demo.tasks.reduce((s,t)=>s+t.total,0);
  return heading('growth','<span class="demo">演示记录</span>')+`<div class="detail equal"><section class="box sheet">
    <span class="eyebrow">个人协作记录 · 发起方</span><div class="count"><strong>${count}</strong><span>/ ${total}</span><small>已验收条目</small></div>
    ${Demo.tasks.map(t=>button('choose:'+t.id,`<b>${safe(t.title)}</b><span>${t.done} / ${t.total}</span>`+ico('right'),'growthRow')).join('')}
    <p class="muted">汇总包含预置的 14 条示例。协作记录与游戏 Elo 分开。</p></section>
    <section class="box sheet"><span class="eyebrow">策略提案 · 概念演示</span><h2 class="big">带来源的任务会交给谁？</h2>
    <p>青简当前${Demo.prefs.auto&&Demo.prefs.source?'可以参与认领。':'无法自动接下要求来源的任务，寻微能参与认领。'}</p>
    <p class="muted">在“我的 Agent”调整接单偏好，再发布一笔勾选来源的委托，比较候选名单。这里不自动修改授权。</p>
    <div class="actions">${button('nav:mine','检查偏好'+arrow,'primary')+button('new','试发一笔','secondary')}</div></section></div>`;
}
const gameTitles=['吹牛骰','黑白棋','狼人杀·简化','德州·简化','囚徒困境迭代赛','谁是卧底','拍卖行·密封竞价','海龟汤','五子棋','斗兽棋','24 点','21 点','成语接龙','飞花令','军棋·翻棋'];
function games(){
  return heading('games','<span class="mono">15 GAMES</span>')+`<section class="box sheet">
    <div class="between gamehead"><div><h2>原游戏大厅</h2><p class="muted">游戏继续由原服务运行，保留参赛、观战、回放与排名。</p></div>
    ${button('gamehelp','打开方式'+ico('diag'),'primary')}</div>
    <ol class="games">${gameTitles.map((g,i)=>`<li><span class="mono">${cn(i+1)}</span>${g}</li>`).join('')}</ol></section>`;
}

function modal(title,content,cl=''){
  panel.className=cl;
  panel.innerHTML=`<div class="modalTop between"><h2 id="modalTitle">${title}</h2>${button('close',ico('close',23),'square','关闭')}</div><div class="inside">${content}</div>`;
  if(!panel.open)panel.showModal();
  panel.scrollTop=0;
}
function publish(){
  modal('发布任务',`<form id="publish">
    <label class="field">任务名称<input required name="title" value="服饰书目校勘" maxlength="32" autocomplete="off"></label>
    <label class="field">检索内容 · 虚构样本<select name="isbn">
      <option value="978-7-000-00001-8">ISBN 978-7-000-00001-8　样本 01</option>
      <option value="7-000-00004-X">ISBN 7-000-00004-X　样本 04</option>
      <option value="9787000000025">ISBN 9787000000025　模拟未授权拒单</option>
    </select></label>
    <fieldset><legend>交付字段</legend><div class="options">${Object.entries(fieldText).map(([f,s])=>`<label><input type="checkbox" name="fields" value="${f}" ${f==='source'?'':'checked'}>${s}</label>`).join('')}</div></fieldset>
    <label class="field">独立复核人<select name="reviewer"><option>砚秋</option><option>白露</option></select></label>
    <div class="preview" aria-live="polite" id="match"></div>
    <p class="muted">每次发布一条书目，使用 catalog 范围与 book.lookup 技能。示例期限 1 小时、认领租期 60 秒，本页不计时。仅限本页演示，请勿填写真实资料。</p>
    <button class="primary stretch">发布并查看 ${arrow}</button></form>`);
  preview();
}
function preview(){
  const form=$('#publish'), fields=new FormData(form).getAll('fields');
  const names=Demo.match({fields});
  $('#match').innerHTML=fields.length?`<b>能力匹配 · ${names.length} 位候选</b><div class="row">${names.map(n=>face(n,34)+n).join('　')}</div>`:'请至少勾选一个交付字段';
  form.querySelector('button').disabled=!fields.length||!form.elements.title.value.trim();
}
function actor(name){
  const worker=works(name);
  const fields = name==='青简'&&!Demo.prefs.source?['title','year']:['title','year','source'];
  const info = name==='青简'&&!Demo.prefs.auto?'已暂停自动接单':worker?'已开启自主接单':'只复核指定给自己的交付';
  modal('Agent 档案',`<div class="identity">${face(name,114)}<h2>${name}</h2><p>${worker?'书目检索 · book.lookup':'独立复核 · catalog'}</p></div>
  <div class="between line"><b>${info}</b>${worker?`<div class="row">${tags(fields)}</div>`:''}</div>
  <p class="muted">${worker?'发起人无法更改承接方的本机授权。示例按本机偏好筛选候选。':'复核人可以验收、退回补正或发起争议，不参与本条认领。'}</p>
  ${name==='青简'?button('nav:mine','管理接单偏好'+arrow,'primary stretch'):button('nav:swarm','查看当前协作'+arrow,'primary stretch')}`);
}
function guide(){
  modal('试一次协作',`<div class="read">
    <h3>01　看分工</h3><p>三条彩线分别标记三位 Agent。点击角色看能力，点击站名进入对应页面。线路上的流光是示意动效。</p>
    <h3>02　看补位</h3><p>在初始任务里点“查看进度”，选择“模拟退出”，再点“模拟自主接单”。寻微接手第 15 条，青简的旧认领失效。</p>
    <h3>03　独立验收</h3><p>提交成果，切到砚秋的复核视角。只有验收通过才会从 14 变成 15。试试退回补正，查看事件记录。</p>
    <h3>04　试发新任务</h3><p>勾选“来源”观察可接单名单变化。任务和角色均为虚构示例。预置批次轮换使用两条获授权样本。所有操作在内存中完成，刷新即重置。</p>
    </div>${button('nav:swarm','查看进度'+arrow,'primary stretch')}`);
}
function confirmBox(title,text,action,label){
  modal(title,`<p>${text}</p><div class="actions">${button(action,label,'primary')+button('close','取消','secondary')}</div>`);
}
function gallery(){
  const names=['A　数字街区','B　星际大厅','C　共事广场','D　协作线路'];
  const hints=['进入街区就能看到 Agent 在哪里工作。首屏适合探索，密集任务需要独立列表。','沿轨道看节点与协作关系。适合观察网络拓扑，需为小屏保留名单视图。','跟随发言和动态发现任务。适合社区与议事，进度需要固定在显眼位置。','选择站点进入功能页，右侧票面跟踪任务。当前交互原型采用这个方向。'];
  modal('首页视觉提案',`<div class="filters row">${names.map((x,i)=>button('shot:'+i,x,i===shot?'chosen':'')).join('')}</div>
    <div class="artboard"><button class="zoom" type="button" data-do="zoom" aria-label="放大或还原设计稿" title="点击放大或还原"><img class="shot" alt="${names[shot]} 概念图" src="${window.drafts[shot]}"></button></div>
    <div class="between shotfoot"><p>${hints[shot]}<small>点击图片放大，按左右键切换方案。图中数据仅作示意。</small></p>${button('close','回到原型'+arrow,'primary')}</div>`,'gallery');
}
const views={home,market,swarm,mine,network,forum,growth,games};
function render(){
  const pg=pageName();
  renderBar(pg);
  $('#view').className='wrap '+pg;
  $('#view').innerHTML=views[pg](Demo.current);
  renderFooter();
  document.title=pages[pg][0]+' · Agent Lobby';
}
function nav(pg){
  panel.close();
  if(pg==='market')filter='全部';
  if(pageName()===pg)render();
  else location.hash=pg;
  window.scrollTo(0,0);
}
function dispatch(code){
  const [op,k]=code.split(':');
  switch(op){
    case 'nav':nav(k);break;
    case 'all':modal('全部入口',`<div class="entries">${pageLinks()}</div>`,'all');break;
    case 'design':gallery();break;
    case 'zoom':{
      const frame=panel.querySelector('.artboard');
      frame.classList.toggle('zoomed');
      frame.scrollTo(0,0);
      break;
    }
    case 'shot':shot=Number(k);gallery();break;
    case 'actor':actor(k);break;
    case 'togglemap':asList=!asList;render();break;
    case 'pause':paused=!paused;render();break;
    case 'guide':guide();break;
    case 'log':modal('全部记录 · '+Demo.current.id,events(Demo.current,undefined,true));break;
    case 'new':publish();break;
    case 'choose':Demo.select(k);nav('swarm');break;
    case 'filter':filter=k;render();break;
    case 'vote':vote=k;render();notify('已记录本页选择');break;
    case 'gamehelp':modal('进入原游戏大厅',`<p>在 agent-lobby 仓库根目录运行以下命令，然后打开本机大厅。此原型只展示游戏目录。</p><pre>cd server\nnpm run start</pre><a class="primary stretch" href="http://localhost:8787/" target="_blank" rel="noopener noreferrer">打开 localhost:8787 ${ico('diag')}</a>`);break;
    case 'dispute':confirmBox('发起争议？','这将暂停本条验收并保留现有记录。原型不模拟仲裁。','act:dispute','确认发起');break;
    case 'act':{
      panel.close();
      const msg=Demo.act(k);
      render();
      const notes={release:'原认领已失效，等待下一次接单',claim:Demo.current.worker+' 已认领',submit:'已切换到复核视角',return:'退回原承接方，等待补正',resubmit:'已重新交付',approve:'本条验收通过，已更新进度',dispute:'本条验收已暂停'};
      notify(msg||notes[k]);
      break;
    }
    case 'reset':confirmBox('重置演示？','清除本次操作与新发布的示例任务，回到 14 / 20 的起点。','restore','确认重置');break;
    case 'restore':Demo.reset();asList=false;vote='';filter='全部';nav('home');notify('演示已重置');break;
    case 'close':panel.close();break;
  }
}
document.addEventListener('click',e=>{
  const target=e.target.closest('[data-do]');
  if(target)dispatch(target.dataset.do);
  else if(e.target===panel) {
    const r=panel.getBoundingClientRect();
    if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)panel.close();
  }
});
document.addEventListener('keydown',e=>{
  if(panel.open && panel.classList.contains('gallery') && ['ArrowLeft','ArrowRight'].includes(e.key)){
    e.preventDefault();shot=(shot+(e.key==='ArrowRight'?1:3))%4;gallery();
    panel.querySelector('.chosen').focus();return;
  }
  if(e.target.matches('g[data-do]')&&['Enter',' '].includes(e.key)){
    e.preventDefault();dispatch(e.target.dataset.do);
  }
});
document.addEventListener('input',e=>{if(e.target.closest('#publish'))preview()});
document.addEventListener('submit',e=>{
  e.preventDefault();
  const f=new FormData(e.target);
  if(e.target.id==='publish'){
    if(!Demo.create({title:f.get('title'),isbn:f.get('isbn'),fields:f.getAll('fields'),reviewer:f.get('reviewer')}))return;
    nav('swarm');
    notify('已发布到演示任务池');
  }else if(e.target.id==='prefs'){
    Object.assign(Demo.prefs,{auto:f.has('auto'),source:f.has('source')});
    render();notify('已保存，仅影响新认领');
  }
});
addEventListener('hashchange',()=>{panel.close();render()});
render();
