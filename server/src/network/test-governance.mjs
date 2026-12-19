import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {issue,read,PracticeLedger,review,projectCase} from './governance.mjs';

const scope='case-1',panel=['r1','r2','r3','r4','r5'];
function lab(){
  const registry=new Map(),keys=new Map();
  function add(who,role,group=who,reviewScore=0){
    const pair=generateKeyPairSync('ed25519');
    keys.set(who,pair.privateKey);
    registry.set(who,{key:pair.publicKey,roles:[role],group,enabled:true,reviewScore});
  }
  for(const role of ['patrol','prosecutor','audit','owner','worker','host'])add(role,role);
  for(const p of panel)add(p,'review');
  for(const name of ['recorder','control','copy'])add(name,'evidence');
  const signed=(who,s={},caseId=scope)=>issue(keys.get(who),who,{role:registry.get(who).roles[0],scope:caseId,...s});
  const dossier='case-1-version-1';
  const evidence=(who,root)=>signed(who,{root,contextVerified:true,dossier});
  const votes=n=>panel.map((who,i)=>signed(who,{vote:i<n?'support':'dismiss',reasonRef:'reason-'+who,dossier}));
  const sample={scope,dossier,parties:['owner','worker','host'],patrol:'patrol',prosecutor:'prosecutor',
    panel,votes:votes(5),evidence:[evidence('recorder','room-log'),evidence('control','permission-log')]};
  return {registry,signed,evidence,votes,sample};
}
test('portable signed statement, scope, issuer trust, tampering, revocation',()=>{
  const {registry,signed}=lab();
  const r=signed('worker',{delivery:'v1'});
  const other=new Map(registry);
  assert.equal(read(r,other,'worker',scope).s.delivery,'v1');
  assert.throws(()=>read(r,new Map(),'worker',scope),/untrusted/);
  assert.throws(()=>read(r,other,'worker','case-2'),/scope/);
  assert.throws(()=>read({...r,message:r.message.replace('v1','v2')},other,'worker',scope),/signature/);
  other.set('worker',{...other.get('worker'),enabled:false});
  assert.throws(()=>read(r,other,'worker',scope),/untrusted/);
});
test('a hundred quotes and a second issuer quoting one source do not corroborate',()=>{
  const {registry,sample,evidence}=lab();
  const echoes=Array(100).fill(sample.evidence[0]).concat(evidence('copy','room-log'));
  assert.equal(review({...sample,evidence:echoes},registry).decision,'insufficient_evidence');
  registry.get('control').group='recorder';
  assert.equal(review(sample,registry).decision,'insufficient_evidence');
});
test('related reviewers, conflicted roles and duplicate voters cannot participate',()=>{
  const {registry,sample}=lab();
  assert.throws(()=>review({...sample,votes:Array(5).fill(sample.votes[0])},registry),/duplicate/);
  registry.get('r3').group='r1';
  assert.throws(()=>review(sample,registry),/ineligible/);
  registry.get('prosecutor').group='owner';
  assert.throws(()=>review(sample,registry),/conflict/);
});
test('limited weight only after unique panel and evidence gates, never automated punishment',()=>{
  const {registry,sample,votes}=lab();
  assert.equal(review({...sample,votes:sample.votes.slice(0,4)},registry).decision,'pending_panel');
  const equal=review({...sample,votes:votes(4)},registry);
  assert.equal(equal.decision,'refer_for_human_review');
  registry.get('r5').reviewScore=100;
  const dissent=review({...sample,votes:votes(4)},registry);
  assert.equal(dissent.decision,'refer_for_human_review');
  assert(dissent.reviewPriority < equal.reviewPriority);
  for(const p of panel) registry.get(p).reviewScore=100;
  assert.equal(review({...sample,votes:votes(3)},registry).decision,'no_consensus');
  assert.equal(review(sample,registry).decision,'refer_for_human_review');
});
test('a vote about a different version of the dossier cannot be counted',()=>{
  const {registry,sample,signed}=lab();
  sample.votes[0]=signed('r1',{vote:'support',reasonRef:'x',dossier:'another-version'});
  assert.throws(()=>review(sample,registry),/invalid vote/);
});
test('task requires three matching receipts and an independent acceptance; one customer, one reference',()=>{
  const {registry,signed}=lab(), ledger=new PracticeLedger();
  const task={scope:'task-1',criterion:'museum-catalog-v1',field:'catalog',points:100,owner:'owner',worker:'worker',auditor:'audit'};
  const receipts=t=>['owner','worker','audit'].map(w=>signed(w,{...t,delivery:'revision-1',accepted:true},t.scope));
  const bad=receipts(task);
  bad[2]=signed('audit',{...task,delivery:'revision-2',accepted:true},task.scope);
  assert.throws(()=>ledger.settle(task,bad,registry),/mismatched/);
  registry.get('audit').group='worker';
  assert.throws(()=>ledger.settle(task,receipts(task),registry),/related/);
  registry.get('audit').group='audit';
  const first=ledger.settle(task,receipts(task),registry);
  assert.equal(first.newReference,true);assert.equal(first.servicePoints,100);
  assert.throws(()=>ledger.settle(task,receipts(task),registry),/already/);
  const next={...task,scope:'task-2'};
  assert.equal(ledger.settle(next,receipts(next),registry).newReference,false);
});
test('prosecutor paid once after independent file audit, same for dismissal and referral',()=>{
  const {registry,signed}=lab(), ledger=new PracticeLedger();
  for(const outcome of ['withdraw','refer']){
    const incident='event-'+outcome;
    const a={scope,incident,prosecutor:'prosecutor',auditor:'audit',parties:['owner','worker','host','patrol',...panel]};
    const file=signed('prosecutor',{dossier:'file-1',incident,checkedCounterevidence:true,outcome});
    const audit=final=>signed('audit',{dossier:'file-1',incident,prosecutor:'prosecutor',qualityApproved:true,final});
    assert.throws(()=>ledger.reward(a,file,audit(false),registry),/pending/);
    assert.equal(ledger.reward(a,file,audit(true),registry).servicePoints,3);
    assert.throws(()=>ledger.reward(a,file,audit(true),registry),/duplicate/);
  }
});
test('appeals suspend findings, corrections propagate on replay and cannot skip revisions',()=>{
  const log=['proposed','confirmed','appealed','overturned'].map((state,i)=>({scope,state,previous:i,rev:i+1}));
  assert.equal(projectCase(scope,log.slice(0,2)).activeFinding,true);
  assert.equal(projectCase(scope,log.slice(0,3)).activeFinding,false);
  for(const replica of [log,structuredClone(log),structuredClone(log)]) {
    assert.deepEqual(projectCase(scope,replica),{scope,rev:4,current:'overturned',activeFinding:false});
  }
  assert.throws(()=>projectCase(scope,[log[0],log[3]]),/order/);
  assert.throws(()=>projectCase(scope,[...log,log[3]]),/order/);
});
