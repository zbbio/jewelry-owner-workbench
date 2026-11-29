import {createHash,randomBytes} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const ttl=24*60*60*1000;
const confirmationTtl=90*ttl, confirmationMaxIds=32;
const confirmationFields=new Set(['size','certificate','price','classification']);
const writableFields=new Set(['size','certificate']);
const pendingFact=(field,value)=>typeof value==='string'&&
 new RegExp('^(?:'+(field==='size'?'尺寸':'证书')+')?(?:待核实|未核实|待确认)$','u').test(value.trim());
function confirmationValue(field,raw){
 if(typeof raw!=='string'||raw.length>40)return null;
 const value=raw.normalize('NFKC').trim();
 if(field==='certificate')return ['有证书','无证书'].includes(value)?value:null;
 const m=/^(手围|珠径|长度|宽度|高度|直径)\s*(\d{1,4}(?:\.\d{1,2})?)\s*(毫米|厘米|mm|cm)$/iu.exec(value);
 if(!m)return null;
 const mm=Math.round(Number(m[2])*(/^(厘米|cm)$/iu.test(m[3])?1000:100))/100;
 return mm>0&&mm<=10000?m[1]+mm+'毫米':null;
}
const hash=text=>createHash('sha256').update(text,'utf8').digest('hex');
const batch=/^[a-f0-9]{32}$/u;
const tool='album_classify_batch', catalogTool='catalog_create_or_read_card';
const idFormat=/^[a-f0-9]{64}$/u;
export const isAlbumJobId=value=>typeof value==='string' && value.length===64 && idFormat.test(value);
// Call only after allowRequest. The existing login is single-owner; isolate its signed sessions.
export function albumJobScope(req,requiresAuth){
  if(!requiresAuth)return 'preview';
  const session=(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith('mvp_session='))?.slice(12);
  return session?'auth:'+hash(session):null;
}
const project=(id,row)=>({id,status:row.status,
  ...(row.code?{code:row.code}:{}),
  ...(row.status==='completed'?{total:row.total,batchId:row.batch_id}:{})});

export function openAlbumJobs({dir,run,publication,runCatalog,catalogPublication,catalogProjection,catalogConfirmation,catalogFacts,activeWrite=()=>null,clock=Date.now}){
  mkdirSync(dir,{mode:0o700,recursive:true});
  // Separate SQLite writer reservation: service overlap must not interrupt a live worker.
  const guard=new DatabaseSync(path.join(dir,'album-jobs.runner.sqlite'));
  try { guard.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); }
  catch(cause){guard.close();throw new Error('ALBUM_JOBS_ALREADY_OPEN',{cause});}
  let db;
  try{
    db=new DatabaseSync(path.join(dir,'album-jobs.sqlite'));
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA secure_delete=ON;
      PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS album_jobs (
        id_hash TEXT PRIMARY KEY, scope TEXT NOT NULL, input_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('accepted','running','completed','failed')),
        created_at INTEGER NOT NULL, finished_at INTEGER, code TEXT, total INTEGER, batch_id TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS album_jobs_one_active ON album_jobs((1))
        WHERE status IN ('accepted','running');
      CREATE INDEX IF NOT EXISTS album_jobs_retention ON album_jobs(finished_at);
      CREATE TABLE IF NOT EXISTS album_shared_runs (
        id_hash TEXT PRIMARY KEY, match_key TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS album_joined_requests (
        id_hash TEXT PRIMARY KEY, scope TEXT NOT NULL, input_hash TEXT NOT NULL, run_hash TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS album_joined_run ON album_joined_requests(run_hash);
      CREATE TABLE IF NOT EXISTS catalog_jobs (
        id_hash TEXT PRIMARY KEY, scope TEXT NOT NULL, input_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('accepted','running','completed','failed')),
        created_at INTEGER NOT NULL, finished_at INTEGER, code TEXT, total INTEGER, batch_id TEXT,
        expected_batch TEXT NOT NULL, expected_total INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS catalog_jobs_one_active ON catalog_jobs((1))
        WHERE status IN ('accepted','running');
      CREATE INDEX IF NOT EXISTS catalog_jobs_retention ON catalog_jobs(finished_at);
    `);
  }catch(error){db?.close();guard.close();throw error;}
  const q=sql=>db.prepare(sql);
  const live=q("SELECT 1 AS active FROM album_jobs WHERE status IN ('accepted','running') LIMIT 1");
  const existing=q('SELECT scope,input_hash,status,code,total,batch_id,finished_at FROM album_jobs WHERE id_hash=?');
  const share=q('INSERT INTO album_shared_runs VALUES(?,?)');
  const inherit=q('INSERT INTO album_joined_requests VALUES(?,?,?,?)');
  const matching=q("SELECT j.id_hash,j.status FROM album_jobs j JOIN album_shared_runs r USING(id_hash) WHERE r.match_key=? AND j.status IN ('accepted','running')");
  const joined=q('SELECT a.scope,a.input_hash,j.status,j.code,j.total,j.batch_id,j.finished_at FROM album_joined_requests a JOIN album_jobs j ON j.id_hash=a.run_hash WHERE a.id_hash=?');
  const knownShared=q('SELECT 1 FROM album_shared_runs WHERE id_hash=? UNION ALL SELECT 1 FROM album_joined_requests WHERE id_hash=?');

  const scopedAlbum=key=>existing.get(key)||joined.get(key);
  const insert=q("INSERT INTO album_jobs(id_hash,scope,input_hash,status,created_at) VALUES(?,?,?,'accepted',?)");
  const running=q("UPDATE album_jobs SET status='running' WHERE id_hash=? AND status='accepted'");
  const terminal=q("UPDATE album_jobs SET status=?,finished_at=?,code=?,total=?,batch_id=? WHERE id_hash=? AND status='running'");
  const old=q('DELETE FROM album_jobs WHERE finished_at IS NOT NULL AND finished_at<=? AND id_hash NOT IN (SELECT id_hash FROM album_shared_runs)');
  const trim=q(`DELETE FROM album_jobs WHERE id_hash IN
    (SELECT id_hash FROM album_jobs WHERE finished_at IS NOT NULL AND id_hash NOT IN (SELECT id_hash FROM album_shared_runs) ORDER BY finished_at DESC, rowid DESC LIMIT -1 OFFSET 256)`);
  // Same SQLite reservation/transaction and the same runner guard as album jobs.
  // A companion table keeps old binaries from interpreting catalog rows as album rows.
  const catalogLive=q("SELECT 1 AS active FROM catalog_jobs WHERE status IN ('accepted','running') LIMIT 1");
  const catalogExisting=q('SELECT scope,input_hash,status,code,total,batch_id,finished_at,expected_batch,expected_total FROM catalog_jobs WHERE id_hash=?');
  const catalogInsert=q("INSERT INTO catalog_jobs(id_hash,scope,input_hash,status,created_at,expected_batch,expected_total) VALUES(?,?,?,'accepted',?,?,?)");
  const catalogRunning=q("UPDATE catalog_jobs SET status='running' WHERE id_hash=? AND status='accepted'");
  const catalogTerminal=q("UPDATE catalog_jobs SET status=?,finished_at=?,code=?,total=?,batch_id=? WHERE id_hash=? AND status='running'");
  const catalogOld=q('DELETE FROM catalog_jobs WHERE finished_at IS NOT NULL AND finished_at<=?');
  const catalogTrim=q(`DELETE FROM catalog_jobs WHERE id_hash IN
    (SELECT id_hash FROM catalog_jobs WHERE finished_at IS NOT NULL ORDER BY finished_at DESC, rowid DESC LIMIT -1 OFFSET 256)`);
  let confirmations;
  try{
    db.exec(`CREATE TABLE IF NOT EXISTS catalog_confirmations_v2 (
      id_hash TEXT PRIMARY KEY, scope TEXT NOT NULL, batch_id TEXT NOT NULL,
      finished_at INTEGER NOT NULL, payload TEXT, notified INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS catalog_owner_facts_v1 (
      sku TEXT NOT NULL, field TEXT NOT NULL CHECK(field IN ('size','certificate')),
      fact_version TEXT NOT NULL, value TEXT NOT NULL, source TEXT NOT NULL CHECK(source='owner_confirmed'),
      scope TEXT NOT NULL, job_hash TEXT NOT NULL, batch_id TEXT NOT NULL, request_id TEXT NOT NULL, confirmed_at INTEGER NOT NULL,
      PRIMARY KEY(sku,field), UNIQUE(scope,request_id)
    );
    CREATE INDEX IF NOT EXISTS catalog_confirmations_v2_scope ON catalog_confirmations_v2(scope,finished_at DESC);
    CREATE INDEX IF NOT EXISTS catalog_confirmations_v2_retention ON catalog_confirmations_v2(finished_at DESC);`);
    // First-version snapshots can be migrated only while the original completed job still proves their scope.
    if(q("SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog_confirmation_snapshots'").get()){
      q(`INSERT OR IGNORE INTO catalog_confirmations_v2(id_hash,scope,batch_id,finished_at,payload,notified)
        SELECT j.id_hash,j.scope,j.batch_id,j.finished_at,s.payload,s.notified FROM catalog_jobs j
        JOIN catalog_confirmation_snapshots s ON j.id_hash=s.id_hash
        WHERE j.status='completed' AND j.batch_id IS NOT NULL AND j.finished_at>?`).run(clock()-confirmationTtl);
    }
    const fields="id_hash,scope,batch_id,finished_at,payload,notified";
    const selected=Array(confirmationMaxIds).fill('?').join(',');
    confirmations={
      save:q(`INSERT OR IGNORE INTO catalog_confirmations_v2(id_hash,scope,batch_id,finished_at,payload)
        SELECT id_hash,scope,batch_id,finished_at,? FROM catalog_jobs WHERE id_hash=? AND status='completed'`),
      expire:q("DELETE FROM catalog_confirmations_v2 WHERE finished_at<=?"),
      trim:q(`DELETE FROM catalog_confirmations_v2 WHERE id_hash IN
        (SELECT id_hash FROM catalog_confirmations_v2 ORDER BY finished_at DESC,rowid DESC LIMIT -1 OFFSET 4096)`),
      signed:q(`SELECT ${fields} FROM catalog_confirmations_v2 WHERE scope=? AND finished_at>?
        ORDER BY finished_at DESC,rowid DESC LIMIT 128`),
      preview:q(`SELECT ${fields} FROM catalog_confirmations_v2 WHERE scope=? AND finished_at>?
        AND id_hash IN (${selected}) ORDER BY finished_at DESC,rowid DESC`),
      receipt:q("SELECT c.payload FROM catalog_confirmations_v2 c JOIN catalog_jobs j ON j.id_hash=c.id_hash AND j.scope=c.scope AND j.batch_id=c.batch_id AND j.finished_at=c.finished_at WHERE c.id_hash=? AND c.scope=? AND c.batch_id=? AND c.finished_at>? AND j.status='completed'"),
      seen:q(`UPDATE catalog_confirmations_v2 SET notified=1 WHERE id_hash=? AND scope=? AND finished_at>?`),
      factRows:q('SELECT * FROM catalog_owner_facts_v1'),
      fact:q('SELECT * FROM catalog_owner_facts_v1 WHERE sku=? AND field=?'),
      request:q('SELECT * FROM catalog_owner_facts_v1 WHERE scope=? AND request_id=?'),
      writeFact:q("INSERT INTO catalog_owner_facts_v1 VALUES(?,?,?,?,'owner_confirmed',?,?,?,?,?)")
    };
  }catch{console.error('CATALOG_CONFIRMATIONS_SETUP_FAILED');}
  const prune=()=>{
    const now=clock(), cutoff=now-ttl;old.run(cutoff);trim.run();catalogOld.run(cutoff);catalogTrim.run();
    try{if(confirmations){confirmations.expire.run(now-confirmationTtl);confirmations.trim.run();}}
    catch{console.error('CATALOG_CONFIRMATIONS_RETENTION_FAILED');}
  };
  const catalogEnabled=typeof runCatalog==='function'&&typeof catalogPublication==='function'&&typeof catalogProjection==='function';
  const safeCatalogState=()=>{
    try {
      const p=catalogPublication();
      return p?.classificationMode==='deepseek_vision'&&typeof p.batchId==='string'&&batch.test(p.batchId)&&
        Number.isSafeInteger(p.fileCount)&&p.fileCount>0?{batchId:p.batchId,total:p.fileCount,...(p.revision?{revision:p.revision}:{})}:null;
    }catch{return null;}
  };
  const same=(x,y)=>!!x&&!!y&&x.batchId===y.batchId&&x.total===y.total&&x.revision===y.revision;
  // Keep the old schema. An old worker must reject, never run, a versioned in-flight pin.
  const packPin=p=>p.revision?p.batchId+":"+p.revision:p.batchId;
  const unpackPin=row=>{const [batchId,revision]=row.expected_batch.split(":");return {batchId,total:row.expected_total,...(revision?{revision}:{})};};
  const catalogConflict={error:'此任务编号不可用于该请求。',code:'catalog_job_conflict'};
  const notReady={error:'此相册批次尚未就绪，请等本次整理完成后重试。',code:'album_not_ready'};
  const catalogBusy={error:'已有商品卡同步任务在运行，请稍后再试。',code:'catalog_busy'};
  let closed=false;
  q("UPDATE album_jobs SET status='failed', code='interrupted',finished_at=? WHERE status IN ('accepted','running')").run(clock());
  prune();
  const timer=setInterval(()=>{try{prune();}catch{console.error('ALBUM_JOBS_RETENTION_FAILED');}},60*60*1000);
  timer.unref();
  function finish(key,status,{code=null,total=null,batchId=null}={}){
    terminal.run(status,clock(),code,total,batchId,key);
    prune();
  }
  function start(key,text,sourcePin,contextualAlbum){
    setImmediate(async()=>{
      if(closed)return;
      try{
        if(running.run(key).changes!==1)return;
        const prior=await publication();
        const out=await run(text,{albumSourcePin:sourcePin,contextualAlbum});
        if(out?.albumJobCode==='needs_clarification')return finish(key,'failed',{code:'needs_clarification'});
        const r=out?.receipt;
        const v=r?.result;
        if(out?.tool!==tool || r?.tool!==tool || r?.status!=='completed' ||
           v?.classificationMode!=='deepseek_vision'||v?.publishStatus!=='published'||
           !Number.isSafeInteger(v.total)||v.total<1||typeof v.batchId!=='string'||!batch.test(v.batchId)||v.batchId===prior?.batchId){
          return finish(key,'failed',{code:'album_failed'});
        }
        const active=await publication();
        if(active?.batchId!==v.batchId||active?.fileCount!==v.total||active?.classificationMode!=='deepseek_vision')
          return finish(key,'failed',{code:'album_failed'});
        finish(key,'completed',{total:v.total,batchId:v.batchId});
      }catch{
        try{finish(key,'failed',{code:'album_failed'});}catch{console.error('ALBUM_JOB_STATE_WRITE_FAILED');}
      }
    });
  }
  function submit(suppliedId,scope,text,shareKey,sourcePin,{contextualAlbum=false}={}){
    const id=isAlbumJobId(suppliedId)?suppliedId:randomBytes(32).toString('hex');
    const key=hash(id), input=hash(text);
    db.exec('BEGIN IMMEDIATE');
    try{
      prune();
      const row=scopedAlbum(key);
      const conflict={error:'此任务编号不可用于该请求。',code:'album_job_conflict'};
      const busy={error:'已有相册或商品卡任务正在运行，请稍后再试。',code:'album_busy'};
      let result;
      if(row)result=row.scope===scope&&row.input_hash===input?{job:project(id,row)}:conflict;
      else if(catalogExisting.get(key)||knownShared.get(key,key))result=conflict;
      else {
        const writer=activeWrite(), queued=catalogLive.get();
        const inFlight=!queued&&writer!=='catalog'&&isAlbumJobId(shareKey)&&matching.get(shareKey);
        if(inFlight){
          inherit.run(key,scope,input,inFlight.id_hash);
          result={job:{id,status:inFlight.status},joined:true};
        }else if(live.get()||queued||writer)result=busy;
        else{
          insert.run(key,scope,input,clock());
          if(isAlbumJobId(shareKey))share.run(key,shareKey);
          result={job:{id,status:'accepted'},start:()=>start(key,text,sourcePin,contextualAlbum)};
        }
      }
      db.exec('COMMIT');
      return result;
    }catch(e){db.exec('ROLLBACK');throw e;}
  }
  function startCatalog(key,pin,text){
    setImmediate(async()=>{
      if(closed)return;
      try{
        if(catalogRunning.run(key).changes!==1)return;
        if(activeWrite()==='album'||!same(safeCatalogState(),pin))return finishCatalog(key,'failed','album_not_ready');
        if(activeWrite())return finishCatalog(key,'failed','catalog_busy');
        const out=await runCatalog(pin,text);
        if(closed)return;
        const r=out?.receipt, v=r?.result;
        if(v?.status==='requires_album')return finishCatalog(key,'failed','album_not_ready');
        if(v?.status==='unmapped')return finishCatalog(key,'failed','catalog_unmapped');
        const observed=catalogProjection(pin);
        if(out?.tool!==catalogTool||r?.tool!==catalogTool||r?.status!=='completed'||v?.classificationSource!=='album_snapshot'||
           v?.visionCalls!==0||v.batchId!==pin.batchId||observed?.batchId!==pin.batchId||!Number.isSafeInteger(v.total)||v.total<1||observed.total!==v.total)return finishCatalog(key,'failed','catalog_failed');
        completeCatalog(key,{...pin,updatedTotal:v.total});
      }catch(e){
        if(closed)return;
        try{finishCatalog(key,'failed',e?.code==='album_not_ready'?'album_not_ready':e?.statusCode===409?'catalog_busy':'catalog_failed');}
        catch{console.error('CATALOG_JOB_STATE_WRITE_FAILED');}
      }
    });
  }
  function completeCatalog(key,pin){
    if(!confirmations)return finishCatalog(key,'completed',null,pin);
    let payload=null;
    try{
      const summary=catalogConfirmation?.(pin);
      if(summary)payload=JSON.stringify(summary);
    }catch{console.error('CATALOG_CONFIRMATION_SNAPSHOT_FAILED');}
    // Commit the independent snapshot with the terminal receipt. A snapshot-write failure can
    // roll back only this attempt; the existing catalogue publication has already succeeded.
    try{
      db.exec('SAVEPOINT catalog_confirmation_write');
      try{
        if(catalogTerminal.run('completed',clock(),null,pin.updatedTotal??pin.total,pin.batchId,key).changes===1)
          confirmations.save.run(payload,key);
        db.exec('RELEASE catalog_confirmation_write');
      }catch(error){
        db.exec('ROLLBACK TO catalog_confirmation_write; RELEASE catalog_confirmation_write');
        throw error;
      }
    }catch{
      console.error('CATALOG_CONFIRMATION_STORE_FAILED');
      return finishCatalog(key,'completed',null,pin);
    }
    prune();
  }
  function finishCatalog(key,status,code,pin){
    catalogTerminal.run(status,clock(),code,pin?.updatedTotal??pin?.total??null,pin?.batchId??null,key);
    prune();
  }
  function submitCatalog(suppliedId,scope,text,sourceAlbumJobId){
    if(suppliedId!==undefined&&!isAlbumJobId(suppliedId))
      return {error:'商品卡任务编号格式不正确。',code:'invalid_catalog_job_id',httpStatus:400};
    const id=suppliedId??randomBytes(32).toString('hex');
    const key=hash(id);
    const input=hash(JSON.stringify([text,sourceAlbumJobId===undefined?null:[sourceAlbumJobId]]));
    db.exec('BEGIN IMMEDIATE');
    try{
      prune();
      const row=catalogExisting.get(key);
      let result;
      if(row)result=row.scope===scope&&row.input_hash===input?{job:project(id,row)}:catalogConflict;
      else if(scopedAlbum(key)||knownShared.get(key,key))result=catalogConflict;
      else if(live.get()||activeWrite()==='album')result=notReady;
      else if(catalogLive.get()||activeWrite())result=catalogBusy;
      else{
        const pin=catalogEnabled?safeCatalogState():null;
        const specified=sourceAlbumJobId!==undefined;
        const source=specified&&isAlbumJobId(sourceAlbumJobId)?scopedAlbum(hash(sourceAlbumJobId)):null;
        if(!pin||specified&&(!source||source.scope!==scope||source.status!=='completed'||
          source.batch_id!==pin.batchId||source.total!==pin.total))result=notReady;
        else{
          catalogInsert.run(key,scope,input,clock(),packPin(pin),pin.total);
          result={job:{id,status:'accepted'},start:()=>startCatalog(key,pin,text)};
        }
      }
      db.exec('COMMIT');
      return result;
    }catch(e){db.exec('ROLLBACK');throw e;}
  }
  function getFrom(qry,id,scope){
    if(!isAlbumJobId(id)||!scope)return null;
    const row=qry.get(hash(id));
    return row&&row.scope===scope&&(row.finished_at===null||row.finished_at>clock()-ttl)?project(id,row):null;
  }
  function getCatalog(id,scope,ref){
    const job=getFrom(catalogExisting,id,scope);
    if(!job||!ref)return job;
    const pin=unpackPin(catalogExisting.get(hash(id)));
    return pin.batchId===ref.batchId&&pin.revision===ref.revision?job:null;
  }
  function get(id,scope){
    if(!isAlbumJobId(id)||!scope)return null;
    const key=hash(id),row=scopedAlbum(key);
    return row&&row.scope===scope&&(row.finished_at===null||row.finished_at>clock()-ttl||knownShared.get(key,key))?project(id,row):null;
  }
  // Only catalog work is safe to recover without the original text: the accepted row pins the exact batch.
  // If a crash followed publication, the existing projection is validated and the worker does not rewrite it.
  if(catalogEnabled){
    q("UPDATE catalog_jobs SET status='accepted' WHERE status='running'").run();
    for(const row of q("SELECT id_hash,expected_batch,expected_total FROM catalog_jobs WHERE status='accepted'").all())
      startCatalog(row.id_hash,unpackPin(row));
  }
  function close(){
    if(closed)return;
    closed=true;clearInterval(timer);process.removeListener('exit',close);
    try{db.close();}finally{guard.close();}
  }
  process.once('exit',close);
  function previewProofs(raw) {
    if(typeof raw!=='string'||raw.length>confirmationMaxIds*66)return [];
    const ids=raw.split(',').map(id=>id.trim());
    if(ids.length>confirmationMaxIds||!ids.every(isAlbumJobId)||new Set(ids).size!==ids.length)return [];
    return ids.map(hash);
  }
  function uniqueCards(cards){
    const result=new Map();
    for(const c of cards)result.set(c.cardId,result.has(c.cardId)?null:c);
    return result;
  }
  function visibleFacts(raw){
    if(!catalogFacts||!confirmations)return [];
    const own=uniqueCards(raw);
    return confirmations.factRows.all().filter(f=>{
      const card=own.get(f.sku);
      return card&&pendingFact(f.field,card[f.field])&&catalogFacts.version(card)===f.fact_version;
    });
  }
  function applyConfirmedFacts(raw,projected){
    const facts=visibleFacts(raw);
    return projected.map(c=>{
      const matches=facts.filter(f=>f.sku===c.cardId);
      if(!matches.length)return c;
      return {...c,...Object.fromEntries(matches.map(f=>[f.field,f.value])),
        ownerConfirmedFields:matches.map(f=>f.field)};
    });
  }
  function summarizePending(data){
    const fields={},skus=new Set();let count=0;
    if(!Array.isArray(data.products)||data.productCount!==data.products.length||!Number.isSafeInteger(data.itemCount))return null;
    for(const p of data.products){
      if(typeof p?.sku!=='string'||!p.sku||skus.has(p.sku)||!Array.isArray(p.items)||!p.items.length)return null;
      skus.add(p.sku);
      const seen=new Set();
      for(const item of p.items){
        const f=item?.field;
        if(typeof f!=='string'||!f||seen.has(f))return null;
        seen.add(f);count++;
        if(confirmationFields.has(f))fields[f]=(fields[f]??0)+1;
      }
    }
    return count===data.itemCount?{state:'ready',productCount:data.productCount,itemCount:count,fields}:null;
  }
  function taskPending(row,data){
    if(!summarizePending(data))return null;
    let facts=[];
    if(catalogFacts&&confirmations.factRows.all().length){
      facts=visibleFacts(catalogFacts.read());
      if(facts.length&&data.products.some(p=>!p.factVersion)){
        const job=catalogExisting.get(row.id_hash);
        if(job?.status==='completed'&&job.scope===row.scope&&job.batch_id===row.batch_id){
          const bound=uniqueCards(catalogFacts.bound(unpackPin(job))??[]);
          data={...data,products:data.products.map(p=>p.factVersion||!bound.get(p.sku)?p:{...p,factVersion:catalogFacts.version(bound.get(p.sku))})};
        }
      }
    }
    const products=data.products.map(({factVersion,...p})=>({...p,items:p.items.filter(item=>
      !facts.some(f=>f.sku===p.sku&&f.field===item.field&&f.fact_version===factVersion))})).filter(p=>p.items.length);
    return {products,productCount:products.length,itemCount:products.reduce((n,p)=>n+p.items.length,0)};
  }
  function confirmCatalogFact(scope,input){
    const fail=(httpStatus,code,error)=>({httpStatus,code,error});
    const missing=()=>fail(404,'catalog_fact_task_not_found','未找到当前会话可写的本批已完成任务。');
    const conflict=()=>fail(409,'catalog_fact_conflict','该事实已核实、版本已变化，或请求号与原操作不符；本次保留原值。');
    if(!input||typeof input!=='object'||Object.keys(input).sort().join(',')!=='batchId,field,jobId,requestId,sku,value'||
       !isAlbumJobId(input.jobId)||typeof input.batchId!=='string'||!batch.test(input.batchId)||
       typeof input.sku!=='string'||!/^[-_a-z0-9]{1,80}$/iu.test(input.sku)||
       typeof input.requestId!=='string'||!(/^[a-f0-9]{32}$/u.test(input.requestId))||!writableFields.has(input.field))
      return fail(400,'catalog_fact_input','请只提供当前任务的一个货号及尺寸或证书字段。');
    const {sku,field,requestId,batchId,jobId}=input;
    const value=confirmationValue(field,input.value);
    if(!value)return fail(422,'catalog_fact_value',field==='size'?'请指明手围、珠径或其它明确尺寸类型，并给一个带毫米或厘米的正数。':'请明确确认有证书或无证书。');
    if(!scope||scope==='preview'||!confirmations||!catalogFacts)return missing();
    const key=hash(jobId);
    db.exec('BEGIN IMMEDIATE');
    try{
      const job=catalogExisting.get(key);
      if(job?.status!=='completed'||job.scope!==scope||job.batch_id!==batchId){db.exec('ROLLBACK');return missing();}
      const snapshot=confirmations.receipt.get(key,scope,batchId,clock()-confirmationTtl);
      const data=snapshot?.payload&&JSON.parse(snapshot.payload);
      if(!data||!summarizePending(data)){db.exec('ROLLBACK');return missing();}
      const target=data.products.find(p=>p.sku===sku&&p.items.some(i=>i.field===field));
      if(!target){db.exec('ROLLBACK');return fail(409,'catalog_fact_not_pending','该货号字段不在本任务的待核实项。');}
      const prior=confirmations.request.get(scope,requestId);
      if(prior&&(prior.job_hash!==key||prior.batch_id!==batchId||prior.sku!==sku||prior.field!==field||prior.value!==value)){
        db.exec('ROLLBACK');return conflict();
      }
      const same=prior||confirmations.fact.get(sku,field);
      if(same&&!prior){db.exec('ROLLBACK');return conflict();}
      const bound=uniqueCards(catalogFacts.bound(unpackPin(job))??[]).get(sku);
      const version=bound&&catalogFacts.version(bound);
      if(!bound||!pendingFact(field,bound[field])||(target.factVersion&&target.factVersion!==version)||
         (prior&&prior.fact_version!==version)){db.exec('ROLLBACK');return conflict();}
      if(!prior)confirmations.writeFact.run(sku,field,version,value,scope,key,batchId,requestId,clock());
      const read=confirmations.fact.get(sku,field);
      const current=uniqueCards(catalogFacts.read()).get(sku);
      if(!read||read.value!==value||read.request_id!==requestId||!current||catalogFacts.version(current)!==version)
        throw Error('CATALOG_FACT_READBACK_FAILED');
      const remaining=taskPending({id_hash:key,scope,batch_id:batchId},data);
      if(!remaining||remaining.products.some(p=>p.sku===sku&&p.items.some(x=>x.field===field)))
        throw Error('CATALOG_FACT_PENDING_READBACK_FAILED');
      db.exec('COMMIT');
      return {catalogFact:{jobId,batchId,sku,field,value,source:read.source,confirmedAt:read.confirmed_at,replayed:!!prior},
        catalogConfirmation:summarizePending(remaining),remaining};
    }catch(e){db.exec('ROLLBACK');throw e;}
  }
  function listCatalogConfirmations(scope,proofHeader) {
    if(!scope||!confirmations)return [];
    const cutoff=clock()-confirmationTtl;
    let rows;
    if(scope==='preview'){
      const keys=previewProofs(proofHeader);
      if(!keys.length)return [];
      rows=confirmations.preview.all(scope,cutoff,...keys,...Array(confirmationMaxIds-keys.length).fill(''));
    }else rows=confirmations.signed.all(scope,cutoff);
    return rows.map(row=>{
      const entry={key:row.id_hash,batchId:row.batch_id,finishedAt:row.finished_at,notified:row.notified===1};
      try{const data=row.payload&&taskPending(row,JSON.parse(row.payload));if(data)return {...entry,state:'ready',...data};}catch{}
      return {...entry,state:'unavailable'};
    });
  }
  function catalogTaskDetails(job,scope,proofHeader) {
    if(job?.status!=='completed'||!scope||!isAlbumJobId(job.id)||!confirmations)return null;
    const key=hash(job.id);
    if(scope==='preview'&&!previewProofs(proofHeader).includes(key))return null;
    try{
      const row=confirmations.receipt.get(key,scope,job.batchId,clock()-confirmationTtl);
      return row?.payload?taskPending(row,JSON.parse(row.payload)):null;
    }catch{return null;}
  }
  function catalogConfirmationSummary(job,scope,proofHeader) {
    if(job?.status!=='completed'||!scope||!isAlbumJobId(job.id))return;
    const key=hash(job.id);
    // Preview status is deliberately weaker than the existing confirmation-list proof.
    if(scope==='preview'&&!previewProofs(proofHeader).includes(key))return;
    const unavailable={state:'unavailable'};
    if(!confirmations||!batch.test(job.batchId||''))return unavailable;
    try{
      const row=confirmations.receipt.get(key,scope,job.batchId,clock()-confirmationTtl);
      if(!row?.payload)return unavailable;
      const data=taskPending({id_hash:key,scope,batch_id:job.batchId},JSON.parse(row.payload));
      return data?summarizePending(data):unavailable;
    }catch{return unavailable;}
  }
  function markCatalogConfirmationSeen(scope,key,proofHeader) {
    if(!scope||!isAlbumJobId(key)||!confirmations)return false;
    if(scope==='preview'&&!previewProofs(proofHeader).includes(key))return false;
    return confirmations.seen.run(key,scope,clock()-confirmationTtl).changes===1;
  }
  const isCoordinated=id=>isAlbumJobId(id)&&!!knownShared.get(hash(id),hash(id));
  return {submit,get,isCoordinated,submitCatalog,getCatalog,listCatalogConfirmations,catalogConfirmationSummary,catalogTaskDetails,markCatalogConfirmationSeen,confirmCatalogFact,applyConfirmedFacts,close};
}
