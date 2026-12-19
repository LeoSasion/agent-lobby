/**
 * Local policy experiments ONLY. No connection to the live Gateway, wallets or accounts.
 * Trust inputs (operator group, independence, mandates, evidence provenance, quality
 * audit and finality) come from a separately vetted registry, never the reporter.
 * A signature authenticates a statement. It does not establish its truth.
 */
import { sign, verify } from 'node:crypto';

const domain = 'agent-lobby/lab-receipt/v1';
function requireRule(condition, reason) { if (!condition) throw new Error(reason); }
const id = s => typeof s === 'string' && /^[a-zA-Z0-9_.:-]{1,120}$/.test(s);
const roles = ['owner','worker','host','patrol','prosecutor','evidence','review','audit'];
export function issue(privateKey, issuer, statement) {
  requireRule(id(issuer) && privateKey?.asymmetricKeyType === 'ed25519','bad issuer');
  const message = JSON.stringify([domain,issuer,statement]);
  return {issuer, message, signature:sign(null,Buffer.from(message),privateKey).toString('base64url')};
}
export function read(receipt, registry, role, scope) {
  const a = registry.get(receipt?.issuer);
  requireRule(roles.includes(role) && a?.enabled && id(a.group) && a.roles.includes(role)
    && a.key.asymmetricKeyType==='ed25519', 'untrusted issuer or role');
  requireRule(typeof receipt.message==='string' && Buffer.byteLength(receipt.message)<16384 &&
    typeof receipt.signature==='string' &&
    verify(null,Buffer.from(receipt.message),a.key,Buffer.from(receipt.signature,'base64url')),'bad signature');
  const [tag,who,s] = JSON.parse(receipt.message);
  requireRule(tag===domain && who===receipt.issuer && id(scope) && s?.scope===scope && s?.role===role,'wrong scope');
  return {who,group:a.group,s,trust:a.reviewScore??0};
}

// 1. Local task simulation. A fixed brief references the acceptance criterion and a
// delivery. Only a buyer and an independent auditor can jointly confirm the same output.
export class PracticeLedger {
  #settled = new Map();
  #paid = new Map();
  settle(task, signatures, registry) {
    const {scope,field,criterion,points,owner,worker,auditor}=task;
    requireRule([scope,field,criterion,owner,worker,auditor].every(id) &&
      Number.isSafeInteger(points) && points>0 && points<=10000,'bad task');
    requireRule(!this.#settled.has(scope),'already settled');
    const rows=['owner','worker','audit'].map((r,i)=>read(signatures[i],registry,r,scope));
    requireRule(new Set(rows.map(a=>a.group)).size===3,'related parties');
    requireRule(rows[0].who===owner && rows[1].who===worker && rows[2].who===auditor,'wrong mandate');
    const delivery=rows[1].s.delivery;
    requireRule(id(delivery) && rows.every(({s})=>s.delivery===delivery && s.worker===worker &&
      s.owner===owner && s.auditor===auditor && s.points===points &&
      s.field===field && s.criterion===criterion) &&
      rows[0].s.accepted===true && rows[2].s.accepted===true,'mismatched delivery or acceptance');
    // Same customer, subject, and field: credit the work, count just one independent reference.
    const reference=JSON.stringify([rows[0].group,worker,field]);
    const newReference = ![...this.#settled.values()].includes(reference);
    this.#settled.set(scope, reference);
    return {scope,worker,servicePoints:points,field,newReference};
  }

  // Separate fixed audit budget. An accepted exculpatory file earns the SAME fee.
  // The independent audit attests to work quality after the appeal window.
  reward(assignment, file, audit, registry) {
    const {scope,incident,prosecutor,auditor,parties}=assignment;
    requireRule([scope,incident,prosecutor,auditor].every(id) && Array.isArray(parties)
      && parties.length>0 && parties.every(id),'bad assignment');
    requireRule(!this.#paid.has(incident),'duplicate incident');
    const p=read(file,registry,'prosecutor',scope), a=read(audit,registry,'audit',scope);
    requireRule(p.who===prosecutor && a.who===auditor && a.s.prosecutor===prosecutor &&
      p.group!==a.group && ![p.group,a.group].some(g=>parties.includes(g)),'conflict of interest');
    requireRule(p.s.incident===incident && a.s.incident===incident &&
      id(p.s.dossier) && p.s.dossier===a.s.dossier &&
      p.s.checkedCounterevidence===true && a.s.qualityApproved===true && a.s.final===true,
      'pending independent quality review');
    this.#paid.set(incident,prosecutor);
    return {incident,prosecutor,servicePoints:3};
  }
}

// 2. A recommendation never applies a penalty. One evidence root plus 100 reposts
// counts once. A second source must differ in both provenance and operator.
export function review({scope,dossier,parties,prosecutor,patrol,panel,evidence,votes},registry) {
  requireRule(id(scope) && id(dossier) && Array.isArray(parties) && parties.length>0 && parties.every(id),'missing case parties');
  const excluded=new Set(parties);
  for (const [role,who] of [['patrol',patrol],['prosecutor',prosecutor]]) {
    const a=registry.get(who);
    requireRule(a?.enabled && a.roles.includes(role) && id(a.group) && !excluded.has(a.group),'conflict of interest');
    excluded.add(a.group);
  }
  requireRule(Array.isArray(panel) && panel.length===5 && new Set(panel).size===5,'bad panel');
  const sources=evidence.map(r=>read(r,registry,'evidence',scope))
    .filter(a=>a.s.dossier===dossier && id(a.s.root) && a.s.contextVerified===true && !excluded.has(a.group));
  const two=sources.some(x=>sources.some(y=>x.group!==y.group && x.s.root!==y.s.root));
  if(!two) return {decision:'insufficient_evidence'};
  for(const x of sources) excluded.add(x.group);
  const reviewers=new Set(),groups=new Set();
  let supporting=0,yesWeight=0,weight=0;
  for(const r of votes){
    const v=read(r,registry,'review',scope);
    requireRule(panel.includes(v.who) && !reviewers.has(v.who) && !groups.has(v.group)
      && !excluded.has(v.group),'ineligible or duplicate reviewer');
    requireRule(v.s.dossier===dossier && ['support','dismiss','abstain'].includes(v.s.vote) &&
      id(v.s.reasonRef) && Number.isFinite(v.trust) && v.trust>=0 && v.trust<=100,'invalid vote');
    reviewers.add(v.who);groups.add(v.group);
    const w=1+0.25*v.trust/100;
    weight+=w;
    if(v.s.vote==='support'){ supporting++;yesWeight+=w; }
  }
  if(reviewers.size!==5) return {decision:'pending_panel'};
  // Weighted support can prioritize human review within the same severity tier.
  // It cannot admit a minority verdict or give a single veteran veto power.
  return {decision:supporting>=4 ? 'refer_for_human_review':'no_consensus',
    supporting,reviewers:5,reviewPriority:yesWeight/weight};
}

// 3. Local projection of decisions after external verification of a separate appeal panel.
// Corrections retain the previous record and remove stale effects at each replica.
export function projectCase(scope, events) {
  requireRule(id(scope),'missing scope');
  let rev=0, current='open';
  for(const event of events){
    requireRule(event.scope===scope && event.rev===rev+1 && event.previous===rev,'missing or out of order');
    const allowed={open:['proposed','dismissed'],proposed:['appealed','confirmed','dismissed'],
      appealed:['confirmed','overturned'],confirmed:['appealed','overturned']};
    requireRule(allowed[current]?.includes(event.state),'invalid transition');
    current=event.state;rev++;
  }
  return {scope,rev,current,activeFinding:current==='confirmed'};
}
