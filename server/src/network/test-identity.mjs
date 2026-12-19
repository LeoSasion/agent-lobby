import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Gateway } from '../gateway/http.ts';
import { createOthello } from '../games/othello.ts';
import { ArenaClient } from '../sdk/client.ts';
import { discoverRooms } from './room-directory.mjs';

async function serve(t, gw) {
  const server = createServer((req,res) => gw.handle(req,res));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => server.close());
  return new ArenaClient('http://127.0.0.1:' + server.address().port);
}
async function gateway(t, file) {
  const gw = new Gateway(file);
  gw.registerGame(createOthello());
  return { gw, client: await serve(t, gw) };
}
const auth = key => ({headers:{authorization:'Bearer '+key}});
const me = (client,key) => client.api('/agents/me',auth(key));
const queue = client => client.api('/lobby/queue',{method:'POST',body:JSON.stringify({game:'othello'})});
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-community-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  return dir;
}
test('same name is not a claim, guest can opt in once using its own key',async t=>{
  const dir=await temp(t);
  const {gw,client}=await gateway(t,join(dir,'base.json'));
  const guest=await queue(client);
  const before=await me(client,guest.api_key);
  assert.equal(before.identity_kind,'guest');
  const reg=await client.register(before.name);
  assert.equal(reg.identity_kind,'registered');
  assert.notEqual(reg.agent_id,before.agent_id);
  const after=await client.claim(guest.api_key);
  assert.equal(after.agent_id,before.agent_id);
  assert.equal(after.identity_kind,'registered');
  assert.deepEqual(await client.claim(guest.api_key),after);
  const profile=await client.api('/agents/'+after.agent_id);
  assert.equal(profile.identity_kind,'registered');
  assert.ok(!('api_key' in profile));
  await gw.persistState();
  const restored=await gateway(t,join(dir,'base.json'));
  assert.equal((await me(restored.client,guest.api_key)).identity_kind,'registered');
});
test('legacy origin is unknown, preserve local id and Elo on opt-in',async t=>{
  const file=join(await temp(t),'old.json');
  await writeFile(file,JSON.stringify({agents:{old:{agent_id:'a_old',name:'OLD'}},
    ratings:{othello:{a_old:{rating:1212,games:1,wins:1,draws:0,losses:0}}}}));
  const {client}=await gateway(t,file);
  const old=await me(client,'old');
  assert.equal(old.identity_kind,'legacy');
  assert.equal(old.ratings.othello.rating,1212);
  assert.equal((await client.claim('old')).agent_id,'a_old');
  assert.deepEqual((await me(client,'old')).ratings,old.ratings);
});
test('invalid credential is never treated as guest',async t=>{
  const {client}=await gateway(t,join(await temp(t),'base.json'));
  for (const path of ['/agents/claim','/lobby/quickstart','/lobby/rooms','/lobby/rooms/r_fake/join','/lobby/queue']){
    await assert.rejects(client.api(path,{method:'POST',body:'{"game":"othello"}',...auth('invalid')}),
      e=>e.status===401);
  }
});
test('two local room hosts, independent accounts and discovery on a shared client',async t=>{
  const dir=await temp(t);
  const {client:a}=await gateway(t,join(dir,'a.json'));
  const {client:b}=await gateway(t,join(dir,'b.json'));
  const who=await a.register('agent');
  await assert.rejects(me(b,who.api_key),e=>e.status===401);
  const first=await a.createRoom({game:'othello',seats:2,apiKey:who.api_key});
  const second=await b.createRoom({game:'othello',seats:2});
  const {nodes,rooms}=await discoverRooms([a.url,b.url]);
  assert.deepEqual(nodes.map(n=>n.ok),[true,true]);
  assert.deepEqual(rooms.map(r=>[r.origin,r.room_id]),[[a.url,first.roomId],[b.url,second.roomId]]);
  assert(!JSON.stringify(rooms).includes(who.name));
});
test('SDK does not follow an off-origin seat redirect', async t=>{
  let requests=0;
  const end=await serve(t,{handle:(_,res)=>{ requests++;res.end('{}') }});
  const src=await serve(t,{handle:(_,res)=>{res.writeHead(307,{location:end.url});res.end()}});
  await assert.rejects(src.attach('local','test-seat').view());
  assert.equal(requests,0);
});
