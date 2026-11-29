import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,realpathSync,rmdirSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {isAlbumBatch,viewAlbumRow} from './album-map.mjs';
import {displayClassification,fromLegacy,validateClassification} from './taxonomy.mjs';
import {pendingMaterial} from './album-facets.mjs';

const sha=b=>createHash('sha256').update(b).digest('hex');
const digest=/^[a-f0-9]{64}$/u;
const name=s=>typeof s==='string'&&s.length>0&&s.length<256&&s!=='.'&&s!=='..'&&!/[\/\\:\u0000-\u001f]/u.test(s);
const fields={category:'品类',subtype:'细类',material:'材质'};
const blur=/^(?:模糊|看不清|无法辨认|不清晰|(?:图片|图像|画面|原图)模糊)$/u;
function failure(statusCode,code,message){throw Object.assign(Error(message),{statusCode,code});}
const unavailable=()=>failure(409,'album_batch_unavailable','没有找到本批完整清单，未借用最新批次。');
const notFound=()=>failure(404,'album_job_not_found','未找到当前会话的相册任务。');
function materialValue(value){
 return /^[\p{L}\p{N}][\p{L}\p{N} ·（）()\-]{0,23}$/u.test(value)&&
  !/未知|不详|不清楚|不确定|可能|不是|待确认|待核|顺便|同时|另问|帮我|问价|报价|多少钱|售价|价格|建卡|生成|视频|改成|取消|不整理/u.test(value);
}
export function openAlbumReview({dir,albumRoot}){
 const db=new DatabaseSync(path.join(dir,'album-review.sqlite'));
 db.exec(`PRAGMA busy_timeout=1000;
  CREATE TABLE IF NOT EXISTS album_review_owners(job_hash TEXT PRIMARY KEY, photo_scope TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS album_review_fields(
   batch TEXT NOT NULL, photo TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL,
   actor TEXT NOT NULL, job_hash TEXT NOT NULL, source TEXT NOT NULL, confirmed_at INTEGER NOT NULL,
   PRIMARY KEY(batch,photo,field));`);
 const owner=db.prepare('SELECT photo_scope FROM album_review_owners WHERE job_hash=?');
 const bind=db.prepare('INSERT OR IGNORE INTO album_review_owners(job_hash,photo_scope,at) VALUES(?,?,?)');
 const read=db.prepare('SELECT photo,field,value FROM album_review_fields WHERE batch=?');
 const save=db.prepare("INSERT INTO album_review_fields(batch,photo,field,value,actor,job_hash,source,confirmed_at) VALUES(?,?,?,?,?,?,'owner_confirmed',?)");
 const prune=db.prepare('DELETE FROM album_review_owners WHERE at<?');
 function register(jobId,photoScope){
  if(digest.test(jobId)&&digest.test(photoScope||'')){
   const now=Date.now();prune.run(now-2*86400000);bind.run(sha(jobId),photoScope,now);
  }
 }
 function access(job,scope,photoScope){
  if(!job||job.status!=='completed'||!scope)notFound();
  if(scope!=='preview')return {canEdit:true,actor:scope};
  const row=owner.get(sha(job.id));
  if(row&&row.photo_scope!==photoScope)notFound();
  return {canEdit:!!row,actor:row?'preview:'+row.photo_scope:null};
 }
 function project(manifest,facets){
  if(!isAlbumBatch(manifest?.batchId)||!Array.isArray(manifest.items)||manifest.fileCount!==manifest.items.length||
    !manifest.fileCount||!Array.isArray(facets)||facets.length!==manifest.fileCount)return null;
  const labels=new Map(),known=new Set(), rows=[];
  for(const o of read.all(manifest.batchId)){
   if(!labels.has(o.photo))labels.set(o.photo,{});
   labels.get(o.photo)[o.field]=o.value;
  }
  for(const f of facets){
   const item=f.item, base=viewAlbumRow(item,manifest), c=base.classification;
   if(!name(item?.file)||!name(item.group)||!digest.test(item.sha256||'')||!c.evidenceRefs.length||known.has(item.file))return null;
   known.add(item.file);
   const photoId=sha(JSON.stringify([manifest.batchId,item.file,item.sha256]));
   const corrections=labels.get(photoId)||{};
   const categoryId=corrections.category||c.categoryId, subtypeId=corrections.subtype||c.subtypeId;
   let view=base;
   if(corrections.category||corrections.subtype){
    const evidenceRefs=[...c.evidenceRefs,...Object.keys(corrections).filter(k=>k!=='material').map(k=>'owner-confirmed:'+photoId+':'+k)];
    const replacement=validateClassification({...c,categoryId,subtypeId,evidenceRefs,status:categoryId&&subtypeId?'classified':'needs_review'});
    view={classification:replacement,...displayClassification(replacement)};
   }
   const pending=[];
   if(!categoryId)pending.push('category');
   else if(!subtypeId)pending.push('subtype');
   if(!f.materialSource&&!corrections.material)pending.push('material');
   const obs=manifest.evidence[c.evidenceRefs[0]];
   rows.push({...f,photoId,view,materials:corrections.material?[corrections.material]:f.materials||[pendingMaterial],
    materialSource:corrections.material?'店主确认':f.materialSource,corrections,pending,
    blurred:!categoryId||!subtypeId?[obs.observedCategory,obs.observedSubtype].some(x=>typeof x==='string'&&blur.test(x.trim())):false});
  }
  rows.sort((a,b)=>a.item.file<b.item.file?-1:a.item.file>b.item.file?1:0);
  rows.forEach((r,i)=>{r.number=i+1;});
  return rows;
 }
 function summary(job,manifest,facets,canEdit){
  if(!job?.batchId||job.batchId!==manifest?.batchId||job.total!==manifest.fileCount)return {available:false,total:job.total};
  const rows=project(manifest,facets);
  if(!rows)return {available:false,total:job.total};
  const main=new Map();
  for(const r of rows)if(r.view.classification.categoryId)main.set(r.view.category,(main.get(r.view.category)||0)+1);
  const pending=rows.filter(r=>r.pending.length).map(r=>({photoId:r.photoId,number:r.number,
   fields:r.pending.map(id=>({id,label:fields[id]})),blurred:r.blurred,category:r.view.classification.categoryId?r.view.category:null}));
  return {available:true,canEdit,batchId:job.batchId,total:rows.length,
   categories:[...main].sort((a,b)=>b[1]-a[1]).map(([label,count])=>({label,count})),
   uncategorized:rows.filter(r=>!r.view.classification.categoryId).length,pendingCount:pending.length,pending,
   materialPending:rows.filter(r=>r.pending.includes('material')).length};
 }
 function correct(job,ctx,manifest,facets,snapshotSha,payload){
  if(!ctx.canEdit)failure(403,'album_review_read_only','本次任务没有绑定当前会话的更正权限。');
  if(!payload||Object.keys(payload).sort().join(',')!=='batchId,field,photoId,value'||
     !isAlbumBatch(payload.batchId)||!digest.test(payload.photoId)||!Object.hasOwn(fields,payload.field)||
     typeof payload.value!=='string'||payload.value.length<1||payload.value.length>48)
     failure(400,'album_review_invalid','请只确认同一张照片的一个字段。');
  if(job.batchId!==payload.batchId||manifest?.batchId!==payload.batchId||job.total!==manifest?.fileCount)unavailable();
  const lock=path.join(albumRoot,'.album-publish.lock');
  try{mkdirSync(lock);}catch(e){if(e.code==='EEXIST')failure(409,'album_review_busy','相册正在更新，请刷新同批结果后再确认。');throw e;}
  try{
   if(sha(readFileSync(path.join(albumRoot,'分类结果.json')))!==snapshotSha)unavailable();
   const row=project(manifest,facets)?.find(r=>r.photoId===payload.photoId);
   if(!row)failure(409,'album_photo_not_found','这张照片不在该批，请刷新同批结果。');
   const v=payload.value.normalize('NFKC').trim(), field=payload.field;
   let value=null;
   if(field==='material'){if(materialValue(v))value=v;}
   else if(field==='category')value=fromLegacy({group:v}).categoryId;
   else if(row.view.classification.categoryId)value=fromLegacy({group:row.view.group,type:v}).subtypeId;
   if(!value)failure(422,'album_value_invalid','这不是当前字段可用的单项分类，请核对后只回答这一项。');
   if(row.corrections[field]===value)return {changed:false,number:row.number,label:fields[field]};
   if(row.corrections[field]||!row.pending.includes(field))failure(409,'album_field_conflict','这一项已确认或不再待确认；没有覆盖现有内容。');
   const prefix=path.resolve(albumRoot,'分类结果','版本',manifest.batchId);
   const file=path.join(prefix,row.item.group,row.item.file);
   let intact=false;
   try{intact=realpathSync(file)===file&&sha(readFileSync(file))===row.item.sha256;}catch{}
   if(!intact)failure(409,'album_photo_changed','原图已不可核实；没有写入更正。');
   save.run(manifest.batchId,row.photoId,field,value,ctx.actor,sha(job.id),Date.now());
   return {changed:true,number:row.number,label:fields[field]};
  }finally{rmdirSync(lock);}
 }
 const ownsRegistered=(id,photoScope)=>typeof photoScope==='string'&&owner.get(sha(id))?.photo_scope===photoScope;
 return {register,access,ownsRegistered,project,summary,correct,revision:batchId=>sha(JSON.stringify(read.all(batchId).map(r=>[r.photo,r.field,r.value]).sort())),close:()=>db.close()};
}
