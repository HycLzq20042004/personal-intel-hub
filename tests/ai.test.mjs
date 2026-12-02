import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { IntelligenceService } from '../src/service.mjs';
import { AnalysisQueue } from '../src/ai-queue.mjs';
import { aiConfig, visibleAI } from '../src/ai.mjs';
import { restoreBackup } from '../src/backup.mjs';
import { localAI } from './ai-mock.mjs';

async function setup(t) {
  const mock = await localAI();
  const s = new Store(':memory:',{seed:false});
  const config = aiConfig({}, { enabled:true, baseUrl:mock.baseUrl, model:'fixture', apiKey:mock.key,
    profilePrompt: randomUUID(), timeoutMs:1500 });
  const now = new Date(2026,10,25,12).getTime();
  const ai = new AnalysisQueue(s,config,()=>now);
  t.after(async()=> { await ai.stop(); await mock.close(); s.close(); });
  const src=s.saveSource({ name:'Fixture',kind:'manual',category:'科研技术',url:'https://example.org/' });
  function add(i) {
    const url=src.url+i;
    s.manual({ sourceId:src.id, title: i % 2 ? '工程团队' : 'Hardware engineering', url, content:'Research position '+i,
      deadline:'2027-01-15',deadlineEvidence:url });
    return s.db.prepare('SELECT id FROM items WHERE url=?').get(url).id;
  }
  return { mock,s,ai,config,now,add };
}
const original = x => Object.fromEntries(Object.entries(x).filter(([k]) => !k.startsWith('ai_')));

test('AI handles Chinese and English; annotations preserve originals and restore across versions', async t => {
  const {mock,s,ai,add,config}=await setup(t);
  const ids=[add(1),add(2)];
  const before=ids.map(id=>original(s.item(id)));
  mock.state.payload.score=130;
  assert.equal((await ai.submit(ids)).analyzed,2);
  assert.equal(mock.state.last.response_format.json_schema.strict,true);
  for (const [i,id] of ids.entries()) {
    const item=s.item(id); assert.deepEqual(original(item),before[i]);
    assert.equal(item.ai_score,100); assert.equal(item.ai_status,'done'); assert.equal(item.ai_summary,mock.state.payload.summary);
    assert.deepEqual(item.ai_tags,mock.state.payload.tags); assert.equal(item.ai_model,'fixture');
  }
  mock.state.payload.score=-1;
  await ai.submit([ids[0]]); assert.equal(s.item(ids[0]).ai_score,0);
  assert.deepEqual(s.items({filter:'ai-high',sort:'score'}).items.map(x=>x.id),[ids[1]]);
  assert.equal(s.items({sort:'score'}).items[0].id,ids[1]);
  assert.equal(s.items({filter:'ai-todo'}).total,0);
  const dump=s.exportData();
  for (const secret of [config.apiKey,config.profilePrompt]) {
    assert.ok(!JSON.stringify(dump).includes(secret)); assert.ok(!JSON.stringify(visibleAI(config)).includes(secret));
  }
  const dest=new Store(':memory:',{seed:false});t.after(()=>dest.close());
  restoreBackup(dest,dump); assert.deepEqual(dest.exportData().items,dump.items);
  const old=structuredClone(dump); old.version='1.2.0';
  for (const item of old.items) for (const k of Object.keys(item)) if (k.startsWith('ai_')) delete item[k];
  const legacy=new Store(':memory:',{seed:false});t.after(()=>legacy.close());
  restoreBackup(legacy,old);
  assert.equal(legacy.item(ids[0]).ai_status,'none');assert.equal(legacy.item(ids[0]).ai_score,null);
  assert.deepEqual(legacy.item(ids[0]).ai_tags,[]);
});

test('invalid AI responses are contained, errors persist and slots become available', async t => {
  const {mock,s,ai,add}=await setup(t); const id=add(1); const before=original(s.item(id));
  for (const status of [401,403,429,500]) {
    mock.state.status=status; assert.equal((await ai.submit([id])).failed,1);
    assert.match(s.item(id).ai_error,new RegExp('HTTP '+status));
  }
  mock.state.status=200; mock.state.malformed=true;
  assert.equal((await ai.submit([id])).failed,1);mock.state.malformed=false;
  const valid={...mock.state.payload};
  for(const payload of [{summary:'缺失字段'},{...valid,score:'8'},{...valid,deadline:'2030-01-01'},{...valid,reason:'截止时间未知'},{...valid,summary:'申请窗口为 2028-05-07'},{...valid,summary:'English only'}]) {
    mock.state.payload=payload;assert.equal((await ai.submit([id])).failed,1);
  }
  mock.state.payload=valid;mock.state.delay=250;ai.config.timeoutMs=100;
  assert.equal((await ai.submit([id])).failed,1);assert.match(s.item(id).ai_error,/超时/);
  assert.deepEqual(original(s.item(id)),before);assert.equal(ai.stats().running,0);
  mock.state.delay=0;ai.config.timeoutMs=1500;
  assert.equal((await ai.submit([id])).analyzed,1);
});

test('AI queue has two slots, deduplicates, reserves quota and resets by local calendar day', async t => {
  const {mock,s,ai,add,now}=await setup(t);
  const ids=[1,2,3,4].map(add);ai.config.dailyLimit=3;mock.state.delay=45;
  const work=ai.submit(ids.slice(0,3));assert.equal(ai.stats().running,2);assert.equal(ai.stats().queued,1);
  assert.equal((await ai.submit([ids[0]])).analyzed,0);
  await assert.rejects(ai.submit([ids[3]]),{status:429});
  assert.equal((await work).analyzed,3);assert.equal(mock.state.peak,2);assert.equal(ai.usage().used,3);
  const second=new AnalysisQueue(s,ai.config,()=>now);assert.equal(second.remaining(),0);
  ai.now=()=>now+86400000;assert.equal(ai.remaining(),3);
  s.onArrivals=arrivals=>ai.auto(arrivals);ai.config.autoAnalyze=true;
  const id=add(5);assert.equal(s.item(id).ai_status,'pending');
  while(ai.stats().running) await new Promise(r=>setTimeout(r,5));
  assert.equal(s.item(id).ai_status,'done');
  ai.config.dailyLimit=1;
  assert.equal(s.item(add(6)).ai_status,'none');
  assert.equal(ai.stats().autoLimit.status,429);
});

test('slow AI leaves collection responsive; shutdown cancels active and queued work without touching originals', async t => {
  const {mock,s,ai,add}=await setup(t);
  mock.state.delay=500;
  const ids=[1,2,3].map(add);
  const before=ids.map(id=>original(s.item(id)));
  const work=ai.submit(ids);
  const collector=new IntelligenceService(s,{ fetcher:async()=>({status:200,text:'[]',headers:{}}) });
  const source=s.saveSource({name:'Release fixture',kind:'github',url:'https://github.com/example/fixture',category:'AI 开发'});
  await collector.check(source.id);
  assert.equal(s.source(source.id).status,'ok');
  assert.equal(ai.stats().running,2);
  await ai.stop();
  assert.equal((await work).failed,3);
  assert.equal(ai.stats().running,0);
  for (const [i,id] of ids.entries()) {
    assert.equal(s.item(id).ai_status,'failed');
    assert.deepEqual(original(s.item(id)),before[i]);
  }
  await collector.stop();
});

test('stale AI results cannot attach to a newer source version', async t => {
  const {mock,s,ai,add}=await setup(t);
  const id=add(2);
  mock.state.delay=30;
  const pending=ai.submit([id]);
  const item=s.item(id);
  s.manual({sourceId:item.sources[0].id,title:item.title,url:item.url,content:'A different edition'});
  assert.equal((await pending).failed,1);
  assert.equal(s.item(id).ai_status,'none');
  assert.equal(s.item(id).ai_score,null);
});

test('disabled, missing-key, untrusted endpoints and redirects never dispatch credentials to a new origin', async t => {
  const {mock,ai,add,config}=await setup(t);const id=add(1);
  for(const cfg of [{...config,enabled:false},{...config,apiKey:''}]) {
    ai.config=cfg;assert.equal((await ai.submit([id])).skipped,true);
  }
  assert.equal(mock.state.calls,0);ai.config=config;
  for(const url of ['https://169.254.169.254','https://10.0.0.1','https://[fd00::1]','http://example.org','http://127.0.0.1:5189','http://2130706433:9000','https://user:pass@example.org']) {
    assert.throws(()=>aiConfig(config,{baseUrl:url}));
  }
  const other=await localAI();t.after(other.close);
  assert.equal(aiConfig(config,{baseUrl:other.baseUrl}).apiKey,'');
  mock.state.status=307;mock.state.redirect=other.baseUrl+'/chat/completions';
  assert.equal((await ai.submit([id])).failed,1);assert.equal(other.state.calls,0);
});
