import http from "node:http";
import https from "node:https";
import os from "node:os";
import { readFile,realpath,mkdir } from "node:fs/promises";
import path from "node:path";
import { runAgent,interpretOwnerContext } from "./agent.mjs";
import {createVideoService,trustedVideoProductPins} from "./video-service.mjs";
import {createArkVideoProvider} from "./video-provider.mjs";
import {createImageBackgroundPlanner} from "./image-background-plan.mjs";
import {createImageBackgroundService,IMAGE_MAX_ATTEMPTS} from "./image-background-service.mjs";
import {createArkImageProvider,inspectImage} from "./image-background-provider.mjs";
import {handleImageBackgroundHttp} from "./image-background-http.mjs";
import { catalogResponse } from "./catalog-page.mjs";
import {catalogFactVersion,readCatalogFactCards,readBoundCatalogFactCards} from "./catalog-projection.mjs";
import {renderImagePreview} from "./image-viewer.mjs";
import {createHash,randomUUID} from "node:crypto";
import {buildAlbumFacets} from "./album-facets.mjs";
import {albumJoinPins} from "./album-join-source.mjs";
import {isAlbumBatch,viewAlbumRow} from "./album-map.mjs";
import {demoBase,albumV2Base,dataRoot,sourceRoot,appRoot,python} from "./paths.mjs";
import {openAlbumJobs,albumJobScope,isAlbumJobId} from "./album-jobs.mjs";
import {conversationId,openOwnerConversations} from "./owner-conversations.mjs";
import {openAlbumReview} from "./album-review.mjs";
import {isAlbumIntent,isCatalogIntent,albumFollowupAction,catalogFollowupCommand} from "./album-intent.mjs";
import {currentCatalogAlbum,readCatalogProjection,readCatalogConfirmation,albumPublicationLocked,useCatalogAlbumReview} from "./catalog-projection.mjs";
import {currentToolWrite} from "./tools.mjs";
import {handleAnran} from "./anran-cloud.mjs";
import {allowRequest,readBody,ownerVideoTls,handleOwnerVideoEntry,readOwnerVideoLease} from './access.mjs';
import {openMessagePhotos,isReferenceVideoTurn} from './message-photos.mjs';
import {isUploadedImageTurn,runUploadedImageAgent} from './uploaded-image-agent.mjs';
import {createUploadedImageWorkflow} from './uploaded-image-workflow.mjs';
import {openCatalogFollowupVideo} from './catalog-followup-video.mjs';
import {readCatalogVideoSources} from './catalog-projection.mjs';
const port = Number(process.env.PORT || 33113); const root = new URL("./", import.meta.url);
const imageAttemptsSetting=process.env.MVP_IMAGE_MAX_ATTEMPTS??'1';
if(!/^(?:0|[1-9][0-9]{0,2})$/.test(imageAttemptsSetting)||Number(imageAttemptsSetting)>IMAGE_MAX_ATTEMPTS)throw Error('INVALID_IMAGE_MAX_ATTEMPTS');
const resultRoot = path.join(albumV2Base, "分类结果");
const esc = (value) => String(value).replace(/[&<>\"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[ch]));
const mime = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };
const imageUrl = (group,file,batch) => `/gallery/image?group=${encodeURIComponent(group)}&file=${encodeURIComponent(file)}${batch?'&batch='+encodeURIComponent(batch):''}`;
const galleryJSON = async file => {
  try {const bytes=await readFile(file); return {value:JSON.parse(bytes.toString("utf8")),sha:createHash("sha256").update(bytes).digest("hex")};}
  catch(e) {if(e instanceof SyntaxError||e.code==="ENOENT")return {};throw e;}
};
const pictureTile=(row,manifest,returnFilters)=>{const src=imageUrl(row.item.group,row.item.file,manifest.batchId);
  const params=new URLSearchParams(src.slice(src.indexOf('?')+1));
  for(const [key,value] of returnFilters) if(value) params.set('from_'+key,value);
  const preview='/gallery/preview?'+params;
  return `<a class="tile" data-image-viewer href="${esc(preview)}"><img loading="lazy" src="${esc(src)}" alt="${esc(row.item.file)}"><span>${esc(row.item.file)}</span><small>颜色（看图）：${esc(row.colors.join("、")||"颜色待观察")}</small><small${row.materialSource?` title="${esc(row.materialSource)}"`:""}>${row.corrections?.material?'材质（店主确认）':'材质（资料标注）'}：${esc(row.materials.join("、"))}</small></a>`;};
const galleryUrl = entries=>{const p=new URLSearchParams(entries.filter(([,v])=>v));return "/gallery"+(p.size?"?"+p:"");};
const option = (value,label,selected)=>`<option value="${esc(value)}"${value===selected?" selected":""}>${esc(label)}</option>`;
async function readGalleryBatch(){
 const snapshot=await galleryJSON(path.join(albumV2Base,'分类结果.json'));
 if(!snapshot.value)return {manifest:null,facets:[]};
 const manifest=snapshot.value;
 const [bindings,facts,sales]=await Promise.all([
  galleryJSON(path.join(albumV2Base,"已核单图货号.json")),galleryJSON(path.join(demoBase,"商品卡索引.json")),
  galleryJSON(new URL("./sales-data.json",root))
 ]);
 return {manifest,snapshotSha:snapshot.sha,facets:buildAlbumFacets(Array.isArray(manifest.items)?manifest.items:[],bindings.value,facts.value,facts.sha,sales.value)};
}
async function galleryPage(query) {
  const selectedGroup=query.get("group")||"", color=query.get("color")||"", material=query.get("material")||"";
  const requestedBatch=query.get('batch'), pendingOnly=query.get('review')==='1';
  const {manifest,facets}=await readGalleryBatch();
  const exact=manifest&&requestedBatch!==null&&isAlbumBatch(requestedBatch)&&manifest.batchId===requestedBatch;
  const projected=manifest?albumReview.project(manifest,facets):null;
  if((requestedBatch!==null&&(!exact||!projected))||!manifest||pendingOnly&&!exact){
   return {status:404,html:'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><h1>本批清单暂不可用</h1><p>没有借用最新批次。请返回小珠查看原任务。</p><a href="/">返回小珠</a>'};
  }
  const groups = new Map();
  for (const row of projected||facets) {
    const view=row.view||viewAlbumRow(row.item,manifest), group=manifest.batchId?view.group:row.item.group;
    if(!groups.has(group))groups.set(group,[]);
    groups.get(group).push({...row,view});
  }
  const bound=exact?[['batch',requestedBatch]]:[];
  const pinnedUrl=(entries=[])=>galleryUrl([...bound,...entries]);
  const filtered=Boolean(color||material), scope=selectedGroup?(groups.get(selectedGroup)||[]):[...groups.values()].flat();
  const values=key=>[...new Set(scope.flatMap(row=>row[key]))].sort((a,b)=>a.localeCompare(b,"zh-CN"));
  const drop=(key,title,selected,labels)=>`<label>${title}<select name="${key}">${option("","不限",selected)}${[...new Set([...labels,...(selected?[selected]:[])])].map(v=>option(v,v,selected)).join("")}</select></label>`;
  const filters=`<form class="filters" action="/gallery" method="get">${exact?`<input type="hidden" name="batch" value="${esc(requestedBatch)}">`:""}${selectedGroup?`<input type="hidden" name="group" value="${esc(selectedGroup)}">`:""}${drop("color","颜色（看图）",color,values("colors"))}${drop("material","材质（资料标注）",material,values("materials"))}<button type="submit">筛选照片</button><a href="${esc(pinnedUrl([["group",selectedGroup]]))}">清除筛选</a></form>`;
  let content;
  if(exact&&pendingOnly){
    const rows=projected.filter(r=>r.pending.length);
    const labels={category:'品类',subtype:'细类',material:'材质'};
    const back=[...bound,['review','1']];
    const cards=rows.map(r=>`<article id="photo-${esc(r.photoId)}"><strong>第${r.number}张</strong>
      <p>${esc(r.view.category)} · ${esc(r.view.subtype)}${Object.keys(r.corrections).length?' · 店主已确认更正':''}</p>
      ${r.pending.length?`<p>待确认：${esc(r.pending.map(x=>labels[x]).join('、'))}${r.blurred?' · 原识别记录显示看不清，请看原图或补拍':''}</p>`:''}
      ${pictureTile(r,manifest,back)}</article>`).join('');
    content=`<a class="back" href="${esc(pinnedUrl())}">← 返回本批分类</a><h1>本批待确认照片</h1><p>共 ${rows.length} 张 · 同品类不是同一件</p>${rows.length?`<div class="grid">${cards}</div>`:'<p>本批没有待确认照片。</p>'}`;
  } else if (selectedGroup || filtered) {
    const matches=row=>(!color || row.colors.includes(color)) && (!material || row.materials.includes(material));
    const visibleGroups=(selectedGroup?[[selectedGroup,scope]]:[...groups]).map(([name,rows])=>[name,rows.filter(matches)]);
    const total=visibleGroups.reduce((sum,[,rows])=>sum+rows.length,0);
    const details=rows=>{
      const types=new Map();
      for(const row of rows){
        const section=row.view.status==="classified"?row.view.subtype:"细类待确认";
        if(!types.has(section))types.set(section,[]);
        types.get(section).push(row);
      }
      return [...types].map(([sub,items])=>`<details${filtered||sub!=="细类待确认"?" open":""}><summary>${esc(sub)} · ${items.length} 张</summary><div class="grid">${items.map(r=>pictureTile(r,manifest,[["group",selectedGroup],["color",color],["material",material],...bound])).join("")}</div></details>`).join("");
    };
    content=`<a class="back" href="${esc(filtered&&selectedGroup?pinnedUrl([["color",color],["material",material]]):pinnedUrl())}">← ${filtered&&selectedGroup?"所有品类的筛选结果":"返回全部分类"}</a><h1>${esc(selectedGroup||"筛选结果")}</h1>${filters}<p>共 ${total} 张照片 · 同品类不是同一件</p><p class="facet-note">颜色只看图，不据此推断材质；材质来自本件资料。</p>${total?visibleGroups.filter(([,rows])=>rows.length).map(([name,rows])=>`${selectedGroup?"":`<h2>${esc(name)}</h2>`}${details(rows)}`).join(""):'<p role="status">没有符合当前筛选的照片。</p>'}`;
  } else {
    const names=[...new Set([...Object.keys(manifest.groups||{}),...groups.keys()])];
    content=`<a class="back" href="/">← 返回珠宝助手</a><h1>照片分类</h1>${filters}<p>共 ${manifest.items.length} 张照片</p><div class="categories">${names.map(group=>{
      const items=groups.get(group)||[], item=items[0]?.item;
      const cover=item?`<img src="${imageUrl(item.group,item.file,manifest.batchId)}" alt="${esc(group)}分类封面">`:'<div class="empty">暂无照片</div>';
      return `<a class="category-card" href="${esc(pinnedUrl([["group",group]]))}">${cover}<div class="category-label"><strong>${esc(group)}</strong><span>${items.length} 张</span></div></a>`;
    }).join('')}</div><p class="note">不动原图，不建商品卡。</p>`;
  }
  return {status:200,html:`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>照片分类</title><style>.filters{display:flex;align-items:end;gap:14px;flex-wrap:wrap;margin:16px 0;padding:14px;background:white;border:1px solid #d5e2da;border-radius:12px}.filters label{font-size:15px;display:grid;gap:4px}.filters select,.filters button{font:inherit;padding:7px 12px}.filters a{font-size:16px;color:#175641}.tile small{display:block;font-size:14px;overflow-wrap:anywhere;margin:4px 0}.facet-note{font-size:16px}*{box-sizing:border-box}body{font:20px/1.5 system-ui;max-width:900px;margin:0 auto;padding:28px 22px;background:#f6f7f2;color:#17352b}h1{font-size:32px;margin:12px 0 4px}p{color:#56695e}.eyebrow{margin-bottom:0;color:#8c6a2e;font-weight:700}.back{display:inline-block;color:#175641;padding:10px 0;min-height:48px}.categories{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;margin-top:26px}.category-card{display:block;border-radius:18px;overflow:hidden;background:white;text-decoration:none;color:#17352b;border:1px solid #d5e2da}.category-card img,.empty{width:100%;height:220px;object-fit:cover;background:#edf2ec}.empty{display:grid;place-items:center;color:#738076}.category-label{padding:16px}.category-label strong{display:block;font-size:25px}.category-label span{display:block;font-size:18px;color:#4f685a;margin-top:5px}.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}.tile{display:block;color:#17352b;text-decoration:none;border:1px solid #d5e2da;border-radius:10px;padding:6px;background:white}.tile img{width:100%;aspect-ratio:1;object-fit:cover;border-radius:7px}.tile span{display:block;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.note{font-size:16px;margin-top:24px}@media(max-width:600px){body{padding:16px}h1{font-size:27px}.categories{gap:12px}.category-card img,.empty{height:155px}.category-label{padding:12px}.category-label strong{font-size:22px}.category-label span{font-size:16px}.grid{grid-template-columns:repeat(2,minmax(0,1fr))}}</style>${content}<script type="module" src="/image-viewer.mjs"></script></html>`};
}
const videoDataDir=path.resolve(process.env.MVP_VIDEO_DATA_DIR||path.join(dataRoot||demoBase,'video-demo'));
const videoPins=trustedVideoProductPins({catalogPath:path.join(demoBase,'商品卡索引.json'),sourceRoot});
const videoGenerationCeiling=Number(process.env.MVP_VIDEO_MAX_NEW_GENERATIONS||'1');
const videoService=createVideoService({
  dataDir:videoDataDir,sourceRoot,catalogPath:path.join(demoBase,'商品卡索引.json'),
  referencePath:path.resolve(process.env.MVP_VIDEO_REFERENCE||path.join(videoDataDir,'reference_4s.mp4')),
  provider:createArkVideoProvider({apiKey:process.env.ARK_API_KEY||'',expectedProductSha256:videoPins,enableRealSubmit:process.env.MVP_VIDEO_GENERATE==='1',referenceFileId:process.env.MVP_VIDEO_REFERENCE_FILE_ID||null,assetStatePath:path.join(videoDataDir,'provider-reference.json')}),
  allowGenerate:process.env.MVP_VIDEO_GENERATE==='1',maxNewGenerations:videoGenerationCeiling
});
try{
  const seed=JSON.parse(await readFile(path.join(videoDataDir,'imported-163.json'),'utf8'));
  await videoService.seedImported(seed);
}catch(e){if(e.code!=='ENOENT')throw e;}
await videoService.resumePending();
const requiresAlbumAuth=process.env.MVP_AUTH_REQUIRED==='1';
// Anonymous single-store submission is an explicit deployment choice, never the default.
const imageEnabled=process.env.MVP_IMAGE_WORKFLOW==='1';
const imageWrite=imageEnabled&&process.env.MVP_IMAGE_GENERATE==='1'&&
  (requiresAlbumAuth||process.env.MVP_IMAGE_PUBLIC_DEMO==='1');
const imageService=imageEnabled?createImageBackgroundService({
  dataDir:path.join(dataRoot||demoBase,'image-background'),
  planner:createImageBackgroundPlanner({catalogPath:path.join(demoBase,'商品卡索引.json'),sourceRoot}),
  provider:createArkImageProvider({apiKey:process.env.ARK_API_KEY,enableRealSubmit:imageWrite,
    inspect:bytes=>inspectImage(bytes,{python}),timeoutMs:180000}),
  allowGenerate:imageWrite,maxNewGenerations:Number(imageAttemptsSetting),python
}):null;
const ownerThread=Symbol("owner conversation"), ownerWelcomeShown=Symbol("welcome shown");
const routeJobScope=req=>req[ownerThread]?.scope||albumJobScope(req,requiresAlbumAuth);
function imageContext(req){
  const scope=albumJobScope(req,requiresAlbumAuth);
  // Public preview is one demo scope; protected mode is scoped to a verified demo login.
  return scope?{shopId:'image-'+scope,actorId:'owner-'+scope,role:'owner'}:null;
}
const runOwnerAgent=(text,options={})=>runAgent(text,{...options,videoService,imageService,requestId:options.requestId||randomUUID()});
const albumJobsDir=path.resolve(process.env.ALBUM_JOBS_DB_DIR||path.join(dataRoot||os.homedir(),dataRoot?'album-jobs':'.mvp-album-jobs'));
const albumJobs=openAlbumJobs({
  dir:albumJobsDir,
  run:(text,options)=>runOwnerAgent(text,{...options,albumOnly:true}),
  runCatalog:(catalogBatch,text)=>runOwnerAgent(text,{catalogOnly:true,catalogBatch}),
  catalogPublication:currentCatalogAlbum,catalogProjection:readCatalogProjection,catalogConfirmation:readCatalogConfirmation,
  catalogFacts:{version:catalogFactVersion,read:readCatalogFactCards,bound:readBoundCatalogFactCards},
  activeWrite:()=>currentToolWrite()||(albumPublicationLocked()?'album':null),
  publication:async()=>{
    try{return JSON.parse(await readFile(path.join(albumV2Base,'分类结果.json'),'utf8'));}
    catch(e){if(e.code==='ENOENT'||e instanceof SyntaxError)return null;throw e;}
  }
});
const jobJSON=(res,status,body)=>{
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer'});
  return res.end(JSON.stringify(body));
};
const ownerConversations=openOwnerConversations(albumJobsDir);
const messagePhotos=openMessagePhotos({dir:path.join(dataRoot||demoBase,'message-photos'),python,secure:process.env.MVP_COOKIE_SECURE==='1',
  scopeFor:(req,scope)=>req[ownerThread]?.scope||scope,
  onMessage:(req,m)=>ownerConversations.put(req[ownerThread],'photo',m.messageId,m.text,null,req[ownerWelcomeShown]),
  onTurn:(req,turn)=>ownerConversations.put(req[ownerThread],'media',turn.id,turn.userText,null,req[ownerWelcomeShown])
});
const ownerConversationPath='/api/owner-conversations';
const scopedOwnerPath=/^\/(?:api\/(?:chat$|(?:album-jobs|catalog-jobs|catalog-confirmations|message-photos)(?:\/|$))|(?:style-image|style-video)\/)/u;
function conversationOwner(req){
  const browser=messagePhotos.browserScope(req),login=albumJobScope(req,requiresAlbumAuth);
  return browser&&login?login+':'+browser:null;
}
// Keep the original homepage's media/storage behavior. Only its new album invitations
// need an owner anchor; never expose this browser-scoped record in the conversation sidebar.
function followupThread(req){
 if(req[ownerThread])return req[ownerThread];
 const owner=conversationOwner(req);
 if(!owner)return null;
 const id=createHash('sha256').update('legacy-album-followup/v1:'+owner).digest('hex').slice(0,32);
 return ownerConversations.select('legacy-album-followup:'+owner,id);
}
function publicChatReceipt(out){
  return {reply:out.reply,error:out.error,tool:out.tool,imageJob:out.imageJob,videoJob:out.videoJob,
    ...(out.tool==='video_find_existing'?{receipt:{tool:out.receipt?.tool,status:out.receipt?.status,
      result:{id:out.receipt?.result?.id,productId:out.receipt?.result?.productId}}}:{})};
}
const albumReview=openAlbumReview({dir:albumJobsDir,albumRoot:albumV2Base});
useCatalogAlbumReview(albumReview);
const canReadAlbum=(req,id)=>routeJobScope(req)!=='preview'||!albumJobs.isCoordinated(id)||albumReview.ownsRegistered(id,messagePhotos.getScope(req));
const ownAlbum=(req,id)=>canReadAlbum(req,id)?albumJobs.get(id,routeJobScope(req)):null;
const welcomeAlbumIntent='把这批珠宝照片按实物分组，先不要建卡';
async function pinsForAlbum(req,id,intent,actor){
 if(!actor||ownAlbum(req,id))return;
 try{return await albumJoinPins({sourceRoot,appRoot,text:intent,model:process.env.DEEPSEEK_MODEL});}
 catch{} // Unknown source keeps the original single-run path, never joins.
}
const followupText='要继续完善本批已有商品卡草稿吗？未匹配的照片不会建立新卡。';
function catalogFollowup(thread,job,summary){
 const current=job&&ownerConversations.followup(thread,job.id);
 const pin=current&&summary.available&&currentCatalogAlbum();
 if(!pin||job.batchId!==pin.batchId||job.total!==pin.fileCount)return null;
 return {state:summary.pendingCount&&!current.skipped?'pending':'ask',
  sourceAlbumJobId:job.id,batchId:pin.batchId,revision:pin.revision,text:followupText};
}
const validFollowupRef=(thread,ref)=>!!thread&&!!ref&&typeof ref==='object'&&
 Object.keys(ref).sort().join(',')==='batchId,revision,sourceAlbumJobId'&&
 isAlbumJobId(ref.sourceAlbumJobId)&&ownerConversations.hasAlbum(thread,ref.sourceAlbumJobId);
const sameFollowupRef=(a,b)=>a?.sourceAlbumJobId===b.sourceAlbumJobId&&a.batchId===b.batchId&&a.revision===b.revision;
function rememberAskedFollowup(thread,source,effective){
 const shown=ownerConversations.rememberFollowup(thread,{sourceAlbumJobId:source.id,batchId:source.batchId,
  revision:effective.revision,text:followupText,total:source.total,shownAt:Date.now()});
 return shown?.batchId===source.batchId?shown:null;
}
async function ensureDisplayedFollowup(req,thread,ref){
 if(!validFollowupRef(thread,ref))return null;
 const saved=ownerConversations.shownFollowup(thread,ref.sourceAlbumJobId);
 if(sameFollowupRef(saved,ref))return saved;
 const scope=routeJobScope(req),source=ownAlbum(req,ref.sourceAlbumJobId);
 if(source?.status!=='completed'||source.batchId!==ref.batchId)return null;
 if(!albumReview.access(source,scope,messagePhotos.getScope(req)).canEdit)return null;
 const {manifest,facets}=await readGalleryBatch();
 const effective=catalogFollowup(thread,source,albumReview.summary(source,manifest,facets,false));
 return effective?.state==='ask'&&sameFollowupRef(effective,ref)?rememberAskedFollowup(thread,source,effective):null;
}
async function recordShownFollowup(req,res,thread,payload){
 const shown=Object.keys(payload).length===1&&await ensureDisplayedFollowup(req,thread,payload.albumFollowupShown);
 return shown?jobJSON(res,200,{shown}):jobJSON(res,409,{code:'album_followup_stale',error:'没有可登记的本批商品卡邀请。'});
}
async function handleCatalogFollowup(req,res,payload,thread,interpreted){
 const {text,albumFollowup:reference,albumFollowupDisplayed:displayed}=payload;
 const action=interpreted||albumFollowupAction(text);
 const stale=()=>jobJSON(res,409,{code:'album_followup_stale',error:'这条商品卡邀请已失效，没有借用其他批次。'});
 if(!action||!validFollowupRef(thread,reference)||
    Object.keys(payload).some(k=>!['text','albumFollowup','albumFollowupDisplayed'].includes(k))||
    (displayed!==undefined&&(!validFollowupRef(thread,displayed)||!sameFollowupRef(displayed,reference))))return stale();
 const scope=routeJobScope(req),source=ownAlbum(req,reference.sourceAlbumJobId);
 if(!source||source.status!=='completed'||source.batchId!==reference.batchId)return stale();
 if(!albumReview.access(source,scope,messagePhotos.getScope(req)).canEdit)return stale();
 const id=createHash('sha256').update(JSON.stringify(['album-followup/v1',thread.scope,source.id])).digest('hex');
 const previous=action==='accept'&&albumJobs.getCatalog(id,scope,reference);
 const saved=ownerConversations.shownFollowup(thread,source.id);
 if(previous&&!ownerConversations.followup(thread,source.id))
  return saved?.batchId===source.batchId?jobJSON(res,202,{job:previous}):stale();
 const {manifest,facets}=await readGalleryBatch();
 const preview=albumReview.summary(source,manifest,facets,false);
 const effective=catalogFollowup(thread,source,preview);
 if(!effective||reference.revision!==effective.revision||
    (action==='skip'?effective.state!=='pending':effective.state!=='ask'))return stale();
 // The job ledger is separate: persist the displayed invitation before any job admission.
 if(interpreted&&outdatedDisplay(saved,reference))return stale();
 if(action!=='skip'&&saved?.batchId!==source.batchId&&
    (!displayed||!rememberAskedFollowup(thread,source,effective)))return stale();
 if(action==='skip'||action==='decline'){
  const reply=action==='skip'?'好的，先跳过本批未确认的项目，仍保留待核实。':'好的，先不继续处理这一批商品卡。';
  ownerConversations.put(thread,'chat','album-followup:'+action+':'+source.id,text,
   {reply,...(action==='skip'?{albumFollowupSkip:source.id}:{albumFollowupSource:source.id})});
  return jobJSON(res,200,{reply});
 }
 const {job,start,httpStatus,...failure}=albumJobs.submitCatalog(id,scope,catalogFollowupCommand,source.id);
 if(!job)return jobJSON(res,httpStatus??409,failure);
 try{ownerConversations.put(thread,'catalog',job.id,text,{albumFollowupSource:source.id});return jobJSON(res,202,{job:interpreted?{...job,kind:'catalog'}:job});}
 finally{start?.();}
}

const contextualTTL=15*60*1000;
const freshDisplay=at=>Number.isSafeInteger(at)&&at<=Date.now()&&Date.now()-at<contextualTTL;
const outdatedDisplay=(row,ref)=>!sameFollowupRef(row,ref)||!freshDisplay(row?.shownAt);
const orphanShortReply=/^(?:行(?:啊|呀|吧|的)?|好(?:的|啊|呀|吧)?(?:[，,、 ]*开始吧)?|可以(?:的|啊|呀|吧)?|没问题(?:的|啊|呀|吧)?|同意|确认制作|开始吧|安排吧|做吧|继续(?:完善(?:商品卡(?:草稿)?)?|建卡)?)[。！!]?[ ]*$/u;
const negativeContext=/(?:但(?:是)?|不过|先别|先不|暂不|不要|不用|不需要|不可以|取消|拒绝|没同意|没有同意)/u;
const unquoted=s=>s.trim().normalize('NFKC');
// These are vetoes only, not requirements for entering the model or accepting its result.
const explicitViewOnly=/^(?:我)?(?:只(?:想|要)?(?:先)?|仅(?:想|要)?(?:先)?|先)看(?:看|一下)?(?:现成的|已有的|旧的|已保存的|现有的)?(?:[\s,，、;；]+(?:先)?(?:别|不|不要)(?:做|开始|整理|处理|制作|生成)(?:了|片|视频|短片)?)?[。！!？?]?$/u;
const stopsAction=/(?:[别不](?:要|用|想|必|给我|再)?\s*(?:做|开始|整理|处理|制作|生成)|没(?:让|叫)[你您])/u;
function menuOptions(last){
 if(last?.kind!=='chat'||last.data?._catalogVideo||last.data?.tool||!last.reply)return null;
 const options=new Map();
 for(const m of last.reply.matchAll(/(?:^|[\n；;])\s*([1-9])\s*[.、．)）:：]\s*([^\n；;]{1,120})/gu)){
  if(options.has(m[1]))return null;
  options.set(m[1],m[2].trim());
 }
 return options.size>1?options:null;
}
function hasVideoInvitation(thread,scope,video){
 const pin=catalogVideos.ownerTarget(thread,scope);
 return video?.type==='preview_inquiry'&&video.scope===scope&&!video.shortReplyClosed&&
  freshDisplay(video.shownAt)&&video.expiresAt>Date.now()&&pin?.job===video.jobId&&pin.batch===video.batchId&&pin.revision===video.revision;
}
async function viewInvitation(req,res,thread,scope,focus,shown,video,anchor){
 const links=[];
 const gallery=(batch,label)=>{if(isAlbumBatch(batch))links.push({href:'/gallery?batch='+batch,label});};
 let reply;
 if(focus==='welcome'){
  const {manifest}=await readGalleryBatch();
  if(manifest?.fileCount>0)gallery(manifest.batchId,'查看上次已整理的照片');
  reply=links.length?'这里是上次已整理的相册。':'现在没有已整理的相册可查看。';
 }else if(focus==='catalog'){
  const pin=currentCatalogAlbum(),source=ownAlbum(req,shown.sourceAlbumJobId);
  if(source?.status!=='completed'||!freshDisplay(shown.shownAt)||pin?.batchId!==shown.batchId||
     pin?.revision!==shown.revision||source.batchId!==pin.batchId||source.total!==pin.fileCount)
   return jobJSON(res,409,{code:'album_followup_stale',reply:'本批商品卡邀请已变化，未开始任务。'});
  if(readCatalogProjection(pin)){
   links.push({href:'/catalog',label:'查看本批已有商品卡'});reply='这里是本批已有商品卡。';
  }else{
   gallery(pin.batchId,'查看本批已整理的照片');reply='本批还没有已完成的商品卡，可以先看已整理的照片。';
  }
 }else{
  if(!hasVideoInvitation(thread,scope,video))return jobJSON(res,409,{code:'owner_context_changed',reply:'这条视频邀请已变化，未开始任务。'});
  const prior=ownerConversations.read(thread.owner,thread).turns.findLast(t=>{
   const v=t.data?._catalogVideo;
   return v?.type==='preview_choice'&&v.inquiry&&v.state==='accepted'&&v.id!==video.id&&
    v.batchId===video.batchId&&v.revision===video.revision&&v.jobId===video.jobId;
  });
  const ready=prior&&referenceVideoWorkflow?.catalogPair(scope,prior.data._catalogVideo.id,true);
  for(const j of ready||[]){
   if(j.status==='ready'&&/^\/style-video\/catalog-preview\/media\/[a-f0-9-]{36}$/u.test(j.mediaUrl||''))
    links.push({href:j.mediaUrl,label:'查看 '+j.sku+' 的本批旧片'});
  }
  reply=links.length?'这里是可查看的本批旧片。':'没有可查看的本批旧片。';
 }
 if(!ownerConversations.isLatestTurn(thread,anchor))
  return jobJSON(res,409,{code:'owner_context_changed',reply:'这条邀请已变化，未开始任务。'});
 // Do not make a new ledger turn: the same existing invitation remains the current anchor.
 return jobJSON(res,200,{reply:reply+'没有开始任务，原邀请保留。',invitationPreview:links});
}
function pendingContext(req,thread,last){
 if(last?.kind!=='catalog'||ownerConversations.latestCatalog(thread)!==last.id)return null;
 const pin=catalogVideos.ownerTarget(thread,thread.scope);
 if(!pin||pin.job!==last.id)return null;
 const job=albumJobs.getCatalog(pin.job,thread.scope);
 const details=albumJobs.catalogTaskDetails(job,thread.scope,req.headers['x-catalog-job-ids']);
 return details?.itemCount?{pin,details}:null;
}
function samePending(a,b){
 return !!a&&!!b&&a.job===b.job&&a.batch===b.batch&&a.revision===b.revision;
}
const pendingChanged=res=>jobJSON(res,409,{code:'catalog_pending_changed',reply:'当前商品卡待核实结果已变化，请查看本会话的当前批次。本次没有开始任务。'});
function pendingDetailsText(details){
 const names={size:'尺寸',certificate:'证书',price:'价格',classification:'品类或类型'};
 const label=item=>names[item.field]||'资料';
 const products=details.products.slice(0,8).map(p=>p.sku+'：'+p.items.map(label).join('、'));
 return '本批还有 '+details.productCount+' 件商品、'+details.itemCount+' 项资料待核实。'+
  (products.length?'\n'+products.join('\n'):'')+
  (details.products.length>products.length?'\n其余请查看「商品卡待确认」中的本批明细。':'')+'\n待核实不代表没有证书或尺寸。本次只查看，没有修改资料。';
}
async function contextualOwnerTurn(req,res,payload,thread){
 const {text}=payload||{}, anchored=Object.hasOwn(payload||{},'catalogPendingReplyTo');
 if(!thread||typeof text!=='string'||!text.trim()||text.length>4000||
    !Object.keys(payload).every(k=>['text','welcomeShown','albumFollowupDisplayed','catalogPendingReplyTo'].includes(k))||
    !/^application\/json(?:;|$)/iu.test(req.headers['content-type']||''))return anchored?pendingChanged(res):false;
 const s=unquoted(text), scope=thread.scope, {items,last}=ownerConversations.context(thread);
 const pendingShown=last?.data?.catalogPendingShown;
 const activePending=pendingShown&&pendingContext(req,thread,last);
 if(anchored&&(payload.catalogPendingReplyTo!==last?.id||!samePending(pendingShown,activePending?.pin)))return pendingChanged(res);
 // Structured confirmations, explicit capabilities and ordinary media/table tools retain their own ingress.
 if(isAlbumIntent(text)||isCatalogIntent(text))return false;
 const viewOnly=explicitViewOnly.test(s);
 const denied=negativeContext.test(s)||stopsAction.test(s);
 if(!viewOnly&&!denied&&(isReferenceVideoTurn(text)||isUploadedImageTurn(text)))return false;
 const numeric=/^[1-9]$/u.test(s), menu=numeric?menuOptions(last):null;
 const save=reply=>{
  ownerConversations.put(thread,'chat',randomUUID(),text,{reply});
  return jobJSON(res,200,{reply});
 };
 if(numeric&&!menu?.has(s))return save('这段对话没有可选的这个编号。你可以直接说想做什么。');
 const preview=previewCatalogActor(req,thread), actualOwner=videoOwner(req,thread);
 const video=last?.data?._catalogVideo;
 const shown=ownerConversations.followup(thread)&&last?.data?.albumFollowupShown;
 const focus=menu?'menu':preview&&!actualOwner&&video?.type==='preview_inquiry'?'video':
    shown?'catalog':samePending(pendingShown,activePending?.pin)?'pending':last?.kind==='welcome'?'welcome':null;

 if(!focus&&denied&&/(?:视频|短片)/u.test(s))
  return save('好的，未提交视频制作。');
 const replay=prior=>{
  if(!prior||prior.text!==text)return false;
  const fromWelcome=prior.kind==='album'&&prior.data?.fromWelcome;
  const fromFollowup=prior.kind==='catalog'&&prior.data?.albumFollowupSource;
  if(!fromWelcome&&!fromFollowup)return false;
  // A late welcome retry has no new invitation anchor. A real second yes to the displayed catalog does.
  if(fromWelcome&&focus==='catalog'&&validFollowupRef(thread,payload.albumFollowupDisplayed)&&
     !outdatedDisplay(shown,payload.albumFollowupDisplayed))return false;
  const job=fromWelcome?albumJobs.get(prior.id,scope):albumJobs.getCatalog(prior.id,scope);
  return job?jobJSON(res,202,{job:{...job,kind:prior.kind},replayed:true}):false;
 };
 const priorTask=replay(last);
 if(priorTask)return priorTask;
 const sendVideo=async(anchor,act)=>{
  const result=await catalogVideos.chat({ctx:thread,scope,owner:false,preview:previewVideoOn,conversationPreview:preview,
   text,proof:req.headers['x-catalog-job-ids'],decision:{anchor,act}});
  if(!result)return false;
  const {httpStatus,...out}=result;
  return jobJSON(res,httpStatus,out);
 };
 if(preview&&!actualOwner&&video?.type==='preview_choice'&&video.inquiry&&last.text===text&&!denied&&!viewOnly)
  return sendVideo(last.id,'accept'); // Exact replay, not interpretation or new authorization.
 if(!focus){
  if(!actualOwner&&orphanShortReply.test(s))return save('这段对话没有当前可答复的邀请。你可以直接说想做什么。');
  return false;
 }
 if(focus==='welcome'&&!freshDisplay(last.data?.presentedAt)||
    focus==='catalog'&&(!freshDisplay(shown.shownAt)||
      payload.albumFollowupDisplayed!==undefined&&(!validFollowupRef(thread,payload.albumFollowupDisplayed)||!sameFollowupRef(shown,payload.albumFollowupDisplayed)))||
    focus==='video'&&!hasVideoInvitation(thread,scope,video))
  return jobJSON(res,409,{code:'owner_context_changed',reply:'这条邀请已变化或过期，没有开始新的任务。'});
 // Read-only model step; the current row/version is rechecked after the await.
 let act;
 try{act=await interpretOwnerContext(text,{items,focus});}
 catch{return jobJSON(res,503,{code:'owner_context_unavailable',reply:'暂时没能判断你的回复，没有开始任何任务。'+(focus==='pending'?'你可以在当前对话重试。':'可以在这条邀请下重试。')});}
 if(last&&!ownerConversations.isLatestTurn(thread,last.id)){
  const latest=ownerConversations.context(thread).last;
  const result=replay(latest);
  if(result)return result;
  const choice=latest?.data?._catalogVideo;
  if(focus==='video'&&act==='accept'&&!denied&&!viewOnly&&latest?.text===text&&choice?.inquiry===true&&choice.id===video?.id){
   const result=await sendVideo(latest.id,'accept');
   if(result)return result;
  }
  return jobJSON(res,409,{code:'owner_context_changed',reply:'这条邀请已变化，没有开始新的任务。请看当前消息。'});
 }
 if(focus==='video'&&!hasVideoInvitation(thread,scope,ownerConversations.context(thread).last?.data?._catalogVideo)||
   focus==='catalog'&&!ownerConversations.followup(thread,shown.sourceAlbumJobId))
  return jobJSON(res,409,{code:'owner_context_changed',reply:'这条邀请已关闭或过期，没有开始新的任务。'});
 if(focus==='pending'){
  const current=pendingContext(req,thread,last);
  if(!samePending(pendingShown,current?.pin))return pendingChanged(res);
  if(act==='read')return jobJSON(res,200,{reply:pendingDetailsText(current.details),catalogPendingOpen:true});
  if(act==='end')return save('好的，本轮到这里。商品卡待核实项仍保留。');
  if(act==='switch')return false;
  if(act==='defer'){
   if(!preview&&!actualOwner)return save('好的，待核实项保留。当前会话未开放本批视频邀约。');
   const result=await catalogVideos.chat({ctx:thread,scope,owner:actualOwner,preview:previewVideoOn&&preview,
    conversationPreview:preview&&!actualOwner,text,proof:req.headers['x-catalog-job-ids'],decision:{anchor:last.id,act:'skip'}});
   if(result){const {httpStatus,...out}=result;return jobJSON(res,httpStatus,out);}
   return pendingChanged(res);
  }
  return jobJSON(res,200,{reply:'你是想暂缓核实、查看本批待核实资料，还是结束本轮？本次没有开始任务。',catalogPendingOpen:true});
 }
 const no=denied||act==='decline'||act==='defer';
 const clarify=()=>jobJSON(res,200,{reply:'请说清楚要同意、暂缓，还是改问别的。没有开始新的任务。'});
 if(!act)return clarify();
 if(focus==='menu')return act==='read'?save('你选的是「'+menu.get(s)+'」。这次只查看该选项，没有开始任务。'):clarify();
 const invitation=focus==='welcome'||focus==='catalog'||focus==='video';
 if(invitation&&(viewOnly||act==='read'))return viewInvitation(req,res,thread,scope,focus,shown,video,last.id);
 // Positive/negative routing is semantic; only a clear switch without a safety veto leaves the invitation route.
 if(act==='switch'&&!denied)return false;
 if(focus==='welcome'){
  if(no)return save('好的，先不整理照片。');
  if(act!=='accept'||!freshDisplay(last.data?.presentedAt))return clarify();
  const id=createHash('sha256').update('owner-welcome/v1:'+scope).digest('hex');
  const pin=await pinsForAlbum(req,id,welcomeAlbumIntent,thread);
  // Source fingerprinting is asynchronous: ensure this is still the same visible invitation.
  if(!ownerConversations.isLatestTurn(thread,last.id)||!freshDisplay(last.data?.presentedAt)){
   const current=replay(ownerConversations.context(thread).last);
   return current||jobJSON(res,409,{code:'owner_context_changed',reply:'这条邀请已变化，没有开始新的任务。请看当前消息。'});
  }
  const {job,start,...failure}=albumJobs.submit(id,scope,text,pin?.shareKey,pin?.sourcePin,{contextualAlbum:true});
  if(!job)return jobJSON(res,409,failure);
  try{ownerConversations.put(thread,'album',job.id,text,{fromWelcome:true});return jobJSON(res,202,{job});}
  finally{start?.();}
 }
 if(focus==='catalog'){
  if(!no&&act!=='accept')return clarify();
  const {sourceAlbumJobId,batchId,revision}=shown;
  return handleCatalogFollowup(req,res,{text,albumFollowup:{sourceAlbumJobId,batchId,revision}},thread,no?'decline':'accept');
 }
 if(focus==='video'&&!no&&act!=='accept')return clarify();
 if(preview&&!actualOwner){
  const result=await sendVideo(last.id,no?'decline':act);
  if(result)return result;
 }
 return clarify();
}

const uploadImageAttempts=process.env.MVP_MESSAGE_IMAGE_MAX_ATTEMPTS??'1';
if(!['0','1','unlimited'].includes(uploadImageAttempts))throw Error('INVALID_MESSAGE_IMAGE_BUDGET');
const uploadImageMaxGenerations=uploadImageAttempts==='unlimited'?null:Number(uploadImageAttempts);
const uploadImageGenerate=process.env.MVP_MESSAGE_IMAGE_GENERATE==='1'&&uploadImageMaxGenerations!==0;
const uploadedImages=createUploadedImageWorkflow({
  dataDir:path.join(dataRoot||demoBase,'uploaded-image'),photoRoot:messagePhotos.photoRoot,
  catalogPath:path.join(demoBase,'商品卡索引.json'),sourceRoot,python,
  provider:createArkImageProvider({apiKey:process.env.ARK_API_KEY,enableRealSubmit:uploadImageGenerate,
    inspect:bytes=>inspectImage(bytes,{python}),timeoutMs:180000}),
  allowGenerate:uploadImageGenerate,maxNewGenerations:uploadImageMaxGenerations
});
const styleImageDispatch=context=>runUploadedImageAgent(context,{workflow:uploadedImages,
  apiKey:process.env.MVP_FIXTURE==='1'?null:process.env.DEEPSEEK_API_KEY,model:process.env.DEEPSEEK_MODEL||'deepseek-chat'});
// The registered input file is server-owned. With no config the complete-edit lane is inert.
const referenceVideoConfig=process.env.MVP_REFERENCE_VIDEO_CONFIG;
let referenceVideoWorkflow=null, catalogVideoGrants=[],catalogPreviewVideoGrants=[],catalogPreviewFreshApproval=null,catalogConversationStyle=null;
const previewBudget=process.env.MVP_CATALOG_PREVIEW_MAX_SUBMISSIONS??'0';
if(!['0','2','4'].includes(previewBudget))throw Error('INVALID_CATALOG_PREVIEW_BUDGET');
const conversationVideoOn=!requiresAlbumAuth&&process.env.MVP_CATALOG_PREVIEW_VIDEO==='1';
const previewVideoOn=conversationVideoOn&&previewBudget!=='0';
const productNamesBySha=new Map();
if(referenceVideoConfig){
  const config=JSON.parse(await readFile(referenceVideoConfig,'utf8'));
  catalogVideoGrants=config.catalogVideoGrants??[];
  catalogPreviewVideoGrants=config.catalogPreviewVideoGrants??[];
  catalogPreviewFreshApproval=config.catalogPreviewFreshApproval??null;
  catalogConversationStyle=config.catalogConversationStyle??null;
  if(config.productNamesBySha!==undefined){
    const names=config.productNamesBySha;
    if(!names||typeof names!=='object'||Array.isArray(names))throw Error('INVALID_REFERENCE_VIDEO_PRODUCT_NAMES');
    for(const [digest,value] of Object.entries(names)){
      const name=typeof value==='string'?value.trim():'';
      if(!/^[0-9a-f]{64}$/.test(digest)||!name||Array.from(name).length>32||
         /[<>/\\\x00-\x1f]|DEMO|货号|编号|[0-9]{3,}\s*号|价格|证书|¥/iu.test(name))throw Error('INVALID_REFERENCE_VIDEO_PRODUCT_NAMES');
      productNamesBySha.set(digest,name);
    }
  }
  const attempts=process.env.MVP_REFERENCE_VIDEO_MAX_NEW_GENERATIONS??'1';
  if(!['0','1','unlimited'].includes(attempts))throw Error('INVALID_REFERENCE_VIDEO_BUDGET');
  const dir=path.resolve(process.env.MVP_REFERENCE_VIDEO_DATA_DIR||path.join(dataRoot||demoBase,'reference-video'));
  const allowGenerate=process.env.MVP_REFERENCE_VIDEO_GENERATE==='1'&&attempts!=='0';
  const allowConversationPairs=conversationVideoOn&&attempts!=='0'&&catalogConversationStyle!==null;
  await mkdir(messagePhotos.photoRoot,{recursive:true,mode:0o700});
  const {createReferenceVideoWorkflow}=await import('./reference-video-service.mjs');
  const {createReferenceVideoProvider}=await import('./reference-video-provider.mjs');
  const provider=createReferenceVideoProvider({assetStateDir:path.join(dir,'ark-assets'),enableRealSubmit:allowGenerate||allowConversationPairs||(previewVideoOn&&attempts!=='0'),apiKey:process.env.ARK_API_KEY||''});
  referenceVideoWorkflow=createReferenceVideoWorkflow({
    dataDir:dir,photoRoot:messagePhotos.photoRoot,referenceEntries:config.referenceEntries,knownWorks:config.knownWorks,
    provider,allowGenerate,maxNewGenerations:attempts==='unlimited'?null:Number(attempts),maxPreviewGenerations:previewVideoOn?Number(previewBudget):0,allowConversationPairs,catalogFreshApproval:catalogPreviewFreshApproval,python,catalogPhotoRoot:resultRoot,
    ffmpeg:process.env.MVP_REFERENCE_VIDEO_FFMPEG,ffprobe:process.env.MVP_REFERENCE_VIDEO_FFPROBE
  });
}
const styleVideoDispatch=referenceVideoWorkflow?({messageId,...context})=>{
  const productName=productNamesBySha.get(context.photos[0]?.sha256);
  return runOwnerAgent(context.userText,{referenceVideoWorkflow,referenceVideoContext:{...context,...(productName?{productName}:{})}});
}:undefined;
const catalogVideos=openCatalogFollowupVideo({ownerConversations,albumJobs,workflow:referenceVideoWorkflow,
 grants:catalogVideoGrants,previewGrants:catalogPreviewVideoGrants,freshApproval:catalogPreviewFreshApproval,conversationStyle:catalogConversationStyle,currentCatalogAlbum,readCatalogVideoSources,albumPublicationLocked,resultRoot,mime});
const videoLease=Symbol('catalog owner video lease');
function videoEntryTarget(req,id,job){
  for(const browser of messagePhotos.ownerVideoBrowsers(req)){
    const ctx=ownerConversations.select('preview:'+browser,id);
    const target=ctx&&catalogVideos.ownerTarget(ctx,ctx.scope);
    if(target?.job===job)return {...target,browser};
  }
  return null;
}
function videoOwner(req,ctx){
  if(!ctx)return false;
  if(requiresAlbumAuth)return true;
  const lease=req[videoLease];
  if(lease?.conversation!==ctx.id||lease.expires<=Date.now()||ctx.owner!=='preview:'+lease.browser)return false;
  const target=catalogVideos.ownerTarget(ctx,ctx.scope);
  return target?.job===lease.job&&target.batch===lease.batch&&target.revision===lease.revision;
}
function previewCatalogActor(req,ctx){
  const owner=ctx?.owner;
  if(!conversationVideoOn||!owner?.startsWith('preview:')||owner!==conversationOwner(req))return false;
  // No client-supplied forwarding headers: public POSTs use the actual site's Origin.
  const siteOrigin=(req.socket.encrypted?'https://':'http://')+req.headers.host;
  return req.method!=='POST'||req.headers.origin===siteOrigin;
}
const handleRequest=async (req, res) => {
  try {
    const url=new URL(req.url,"http://localhost");
    if(url.pathname.startsWith("/demo/")) return await handleAnran(req,res,url);
    // Only the registered output MP4 is a customer share; its UUID is the capability.
    if(referenceVideoWorkflow&&['GET','HEAD'].includes(req.method)&&/^\/style-video\/media\/[a-f0-9-]{36}$/.test(url.pathname)&&
       await referenceVideoWorkflow.handleHttp(req,res,url,{}))return;
    if(!await allowRequest(req,res))return;
    if(await handleOwnerVideoEntry(req,res,url,(id,job)=>videoEntryTarget(req,id,job)))return;
    if(ownerVideoTls)req[videoLease]=readOwnerVideoLease(req,messagePhotos.ownerVideoBrowsers(req));
    if(url.pathname===ownerConversationPath||scopedOwnerPath.test(url.pathname)&&url.searchParams.has('conversation')){
      const ids=url.searchParams.getAll('conversation'),lease=req[videoLease];
      const owner=lease&&ids.length===1&&ids[0]===lease.conversation?'preview:'+lease.browser:conversationOwner(req);
      const site=req.headers['sec-fetch-site'],origin=req.headers.origin;
      if((site&&!['same-origin','none'].includes(site))||(origin&&(!URL.canParse(origin)||new URL(origin).host!==req.headers.host)))
        return jobJSON(res,403,{error:'请从当前对话页面访问。'});
      // A fresh browser may land here before the original photo history bootstrap returned.
      if(!owner&&req.method==='GET'&&url.pathname==='/api/message-photos/messages'&&ids.length===1&&conversationId(ids[0]))
        return messagePhotos.handle(req,res,url);
      if(!owner)return jobJSON(res,403,{error:'请从当前浏览器打开对话。'});
      const ctx=ids.length===1?ownerConversations.select(owner,ids[0]):null;
      if(ids.length&&!ctx)return jobJSON(res,404,{error:'这条对话不可用。'});
      if(url.pathname===ownerConversationPath){
        if(req.method!=='GET')return jobJSON(res,405,{error:'此入口只供查看。'});
        if(!ids.length&&url.searchParams.get('followup')==='1'){
          const legacy=followupThread(req);
          return jobJSON(res,200,{turns:legacy?catalogVideos.restore(legacy,'preview',false,ownerConversations.read(legacy.owner,legacy).turns):[]});
        }
        const saved=ownerConversations.read(owner,ctx);
        const previewActor=previewCatalogActor(req,ctx);
        return jobJSON(res,200,{...saved,turns:catalogVideos.restore(ctx,ctx?.scope,videoOwner(req,ctx),saved.turns,
          previewActor&&previewVideoOn&&catalogVideos.previewTarget(ctx,ctx.scope),previewActor)});
      }
      req[ownerThread]=ctx;
    }
    if(url.pathname.startsWith('/style-video/')){
      const preview=url.pathname.startsWith('/style-video/catalog-preview/'),paired=preview||url.pathname.startsWith('/style-video/catalog/');
      const ctx=req[ownerThread];
      const previewConversation=preview&&previewCatalogActor(req,ctx);
      if(paired&&!(preview?previewConversation:videoOwner(req,ctx)))
        return jobJSON(res,404,{error:'没有找到本对话的视频。'});
      if(referenceVideoWorkflow&&await referenceVideoWorkflow.handleHttp(req,res,url,
         {scope:paired?ctx.scope:messagePhotos.getScope(req),preview:previewConversation&&previewVideoOn&&catalogVideos.previewTarget(ctx,ctx.scope),previewConversation}))return;
      return jobJSON(res,404,{error:'没有找到风格视频入口。'});
    }
    if(url.pathname.startsWith('/style-image/')&&await uploadedImages.handleHttp(req,res,url,{scope:messagePhotos.getScope(req),conversation:req[ownerThread]?.id}))return;
    if(url.pathname.startsWith('/api/message-photos/')&&await messagePhotos.handle(req,res,url))return;
    if(req.method==='GET'&&url.pathname==='/message-photo-ui.mjs'){
      const script=await readFile(new URL('./message-photo-ui.mjs',root));
      res.writeHead(200,{'content-type':'text/javascript; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});
      return res.end(script);
    }
    if(handleImageBackgroundHttp(req,res,url,imageService,imageContext(req)))return;
    if(url.pathname.startsWith('/video/')){if(await videoService.handleHttp(req,res,url))return;return jobJSON(res,404,{error:'没有找到视频入口。'});}
    if(req.method==='GET'&&url.pathname==='/album-intent.mjs'){
      const script=await readFile(new URL('./album-intent.mjs',root));
      res.writeHead(200,{'content-type':'text/javascript; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});
      return res.end(script);
    }
    if(req.method==='GET'&&url.pathname==='/image-viewer.mjs'){
      const script=await readFile(new URL('./image-viewer.mjs',root));
      res.writeHead(200,{'content-type':'text/javascript; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});
      return res.end(script);
    }
    const reviewMatch=/^\/api\/album-jobs\/([a-f0-9]{64})\/review$/u.exec(url.pathname);
    if(reviewMatch&&['GET','POST'].includes(req.method)){
      res.setHeader('Vary','Cookie');
      try{
        const site=req.headers['sec-fetch-site'],origin=req.headers.origin;
        if((site&&!['same-origin','none'].includes(site))||
           (origin&&(!/^https?:\/\//u.test(origin)||new URL(origin).host!==req.headers.host)))
          return jobJSON(res,403,{code:'album_review_origin',error:'此请求不是当前相册页面发出。'});
        if(req.method==='POST'&&!/^application\/json(?:;|$)/iu.test(req.headers['content-type']||''))
          return jobJSON(res,415,{code:'album_review_invalid',error:'无效的更正请求。'});
        const scope=routeJobScope(req),job=ownAlbum(req,reviewMatch[1]);
        const ctx=albumReview.access(job,scope,messagePhotos.getScope(req));
        const data=req.method==='POST'?JSON.parse(await readBody(req,2048)):null;
        const {manifest,facets,snapshotSha}=await readGalleryBatch();
        if(req.method==='GET'){
          const summary=albumReview.summary(job,manifest,facets,ctx.canEdit);
          return jobJSON(res,200,{summary,followup:ctx.canEdit?catalogFollowup(followupThread(req),job,summary):null});
        }
        const result=albumReview.correct(job,ctx,manifest,facets,snapshotSha,data);
        const summary=albumReview.summary(job,manifest,facets,ctx.canEdit);
        return jobJSON(res,200,{result,summary,followup:ctx.canEdit?catalogFollowup(followupThread(req),job,summary):null});
      }catch(e){
        return jobJSON(res,e.statusCode||(e instanceof SyntaxError?400:500),
          {code:e.statusCode&&e.code?e.code:'album_review_unavailable',error:e.statusCode&&e.code?e.message:'这条相册结果暂不可用。'});
      }
    }
    if(req.method==='GET'&&(url.pathname==='/api/album-jobs'||url.pathname.startsWith('/api/album-jobs/'))){
      const id=url.pathname.slice('/api/album-jobs/'.length);
      const job=ownAlbum(req,id);
      return job?jobJSON(res,200,{job}):jobJSON(res,404,{error:'未找到相册任务。',code:'album_job_not_found'});
    }
    if(url.pathname==='/api/catalog-confirmations'&&req.method==='GET'){
      const scope=routeJobScope(req);
      if(!scope)return jobJSON(res,401,{error:'请先登录演示'});
      res.setHeader('Vary','Cookie, X-Catalog-Job-Ids');
      return jobJSON(res,200,{batches:albumJobs.listCatalogConfirmations(scope,req.headers['x-catalog-job-ids'])});
    }
    if(req.method==='POST'&&/^\/api\/catalog-confirmations\/[0-9a-f]{64}\/seen$/u.test(url.pathname)){
      const scope=routeJobScope(req), key=url.pathname.split('/')[3];
      if(!albumJobs.markCatalogConfirmationSeen(scope,key,req.headers['x-catalog-job-ids']))return jobJSON(res,404,{error:'未找到待确认通知'});
      res.writeHead(204,{'cache-control':'no-store'});return res.end();
    }
    if(req.method==='GET'&&(url.pathname==='/api/catalog-jobs'||url.pathname.startsWith('/api/catalog-jobs/'))){
      const id=url.pathname.slice('/api/catalog-jobs/'.length);
      const scope=routeJobScope(req),job=albumJobs.getCatalog(id,scope);
      if(!job)return jobJSON(res,404,{error:'未找到商品卡任务。',code:'catalog_job_not_found'});
      res.setHeader('Vary','Cookie, X-Catalog-Job-Ids');
      const catalogConfirmation=albumJobs.catalogConfirmationSummary(job,scope,req.headers['x-catalog-job-ids']);
      return jobJSON(res,200,{job:catalogConfirmation?{...job,catalogConfirmation}:job});
    }
    if(req.method==='GET' && ['/catalog','/catalog/image','/catalog/preview'].includes(url.pathname)){
      const out=await catalogResponse(demoBase,url,albumJobs.applyConfirmedFacts);
      res.writeHead(out.status,{'content-type':out.type,'cache-control':'no-store'});return res.end(out.body);
    }
    if (req.method === "POST" && (req.url === "/api/chat"||req[ownerThread]&&url.pathname==="/api/chat")) {
      const body=await readBody(req); const payload=JSON.parse(body);
      if(req[ownerThread]&&!ownerConversations.select(req[ownerThread].owner,req[ownerThread].id))
        return jobJSON(res,404,{error:'这条对话不可用。'});
      const thread=req[ownerThread], welcomeShown=Boolean(thread&&payload?.welcomeShown===true);
      if(payload&&Object.hasOwn(payload,'catalogFactConfirmation')){
        if(!requiresAlbumAuth||!thread)return jobJSON(res,403,{code:'catalog_fact_owner_required',error:'需要已登录店主和本任务所在会话。'});
        if(Object.keys(payload).length!==1||!/^application\/json(?:;|$)/iu.test(req.headers['content-type']||''))
          return jobJSON(res,400,{code:'catalog_fact_input',error:'一次只接受一项明确的人工确认，不混合其它动作。'});
        catalogVideos.noteDifferentTurn(thread,thread.scope);
        const {httpStatus,...result}=albumJobs.confirmCatalogFact(thread.scope,payload.catalogFactConfirmation);
        return jobJSON(res,httpStatus??200,result);
      }
      const followupCtx=followupThread(req);
      if(thread&&payload?.welcomePresented===true&&Object.keys(payload).length===1&&
         /^application\/json(?:;|$)/iu.test(req.headers['content-type']||'')){
        return ownerConversations.presentWelcome(thread)?jobJSON(res,200,{shown:true}):jobJSON(res,409,{shown:false});
      }
      if(Object.hasOwn(payload||{},'catalogPendingPresented')){
        const id=payload.catalogPendingPresented;
        const origin=req.headers.origin,site=req.headers['sec-fetch-site'];
        if(!thread||Object.keys(payload).length!==1||!isAlbumJobId(id)||!/^https?:\/\//u.test(origin||'')||
           !URL.canParse(origin)||new URL(origin).host!==req.headers.host||(site&&site!=='same-origin')||
           !/^application\/json(?:;|$)/iu.test(req.headers['content-type']||''))return pendingChanged(res);
        const {last}=ownerConversations.context(thread);
        const active=last?.id===id&&pendingContext(req,thread,last);
        if(!active)return pendingChanged(res);
        if(!samePending(last.data?.catalogPendingShown,active.pin))
          ownerConversations.settle(thread,id,{...last.data,catalogPendingShown:active.pin},'catalog');
        return jobJSON(res,200,{shown:true});
      }
      if(thread&&Object.hasOwn(payload||{},'videoInquiryPresented')){
        const id=payload.videoInquiryPresented;
        const valid=Object.keys(payload).length===1&&typeof id==='string'&&/^[a-f0-9-]{36}$/u.test(id)&&
          /^application\/json(?:;|$)/iu.test(req.headers['content-type']||'')&&previewCatalogActor(req,thread)&&
          catalogVideos.markInquiryShown(thread,thread.scope,id);
        return valid?jobJSON(res,200,{shown:true}):jobJSON(res,409,{shown:false});
      }
      if(await contextualOwnerTurn(req,res,payload,thread)!==false)return;
      if(payload&&Object.hasOwn(payload,'catalogPendingReplyTo'))delete payload.catalogPendingReplyTo;
      if(payload&&Object.keys(payload).every(k=>['text','welcomeShown','albumFollowupDisplayed','catalogVideoReply'].includes(k))&&
         /^application\/json(?:;|$)/iu.test(req.headers['content-type']||'')){
        const result=await catalogVideos.chat({ctx:thread||followupCtx,scope:routeJobScope(req),owner:videoOwner(req,thread),preview:previewVideoOn&&previewCatalogActor(req,thread),conversationPreview:previewCatalogActor(req,thread),
          factsOwner:requiresAlbumAuth&&!!thread,approvalStillValid:()=>videoOwner(req,thread)||
            previewVideoOn&&previewCatalogActor(req,thread)&&catalogVideos.previewTarget(thread,thread.scope),
          text:payload.text,action:payload.catalogVideoReply,proof:req.headers['x-catalog-job-ids'],
          allowShortReply:!Object.hasOwn(payload,'albumFollowupDisplayed')&&payload.welcomeShown!==true,
          allowInquiryShortReply:!Object.hasOwn(payload,'albumFollowupDisplayed'),allowPendingSkip:!thread});
        if(result){if(result.httpStatus===200)ownerConversations.closeFollowup(followupCtx);
          const {httpStatus,...out}=result;return jobJSON(res,httpStatus,out);}
      }else if((videoOwner(req,thread)||previewCatalogActor(req,thread))&&payload&&!Object.hasOwn(payload,'catalogVideoReply')&&
          (typeof payload.text==='string'&&payload.text.trim()||Array.isArray(payload.attachments)&&payload.attachments.length)){
        catalogVideos.noteDifferentTurn(thread,thread.scope);
      }
      if(payload&&Object.hasOwn(payload,'catalogVideoReply'))return jobJSON(res,400,{error:'此邀请只接受一项明确回复。'});
      if(payload&&(Object.hasOwn(payload,'albumFollowup')||Object.hasOwn(payload,'albumFollowupLeave')||Object.hasOwn(payload,'albumFollowupShown')||Object.hasOwn(payload,'albumFollowupDisplayed'))){
        const site=req.headers['sec-fetch-site'],origin=req.headers.origin;
        if((site&&!['same-origin','none'].includes(site))||(origin&&(!URL.canParse(origin)||new URL(origin).host!==req.headers.host)))
          return jobJSON(res,403,{error:'请从当前对话页面访问。'});
      }
      if(payload&&Object.hasOwn(payload,'albumFollowupShown'))return await recordShownFollowup(req,res,followupCtx,payload);
      if(payload&&Object.hasOwn(payload,'albumFollowup'))return await handleCatalogFollowup(req,res,payload,followupCtx);
      if(payload&&Object.hasOwn(payload,'albumFollowupLeave')){
        const source=payload.albumFollowupLeave;
        const displayed=payload.albumFollowupDisplayed;
        if(!followupCtx||!isAlbumJobId(source)||!ownerConversations.hasAlbum(followupCtx,source)||
           Object.keys(payload).some(k=>k!=='albumFollowupLeave'&&k!=='albumFollowupDisplayed')||
           (displayed!==undefined&&(!validFollowupRef(followupCtx,displayed)||displayed.sourceAlbumJobId!==source)))
          return jobJSON(res,409,{code:'album_followup_stale',error:'这条商品卡邀请不在当前对话。'});
        if(displayed)await ensureDisplayedFollowup(req,followupCtx,displayed);
        if(ownerConversations.followup(followupCtx,source))ownerConversations.closeFollowup(followupCtx);
        return jobJSON(res,200,{closed:true});
      }
      if(welcomeShown){delete payload.welcomeShown;req[ownerWelcomeShown]=true;}
      if(typeof payload?.text==='string'||Array.isArray(payload?.attachments)){
        if(payload.albumFollowupDisplayed!==undefined){
          await ensureDisplayedFollowup(req,followupCtx,payload.albumFollowupDisplayed);
          delete payload.albumFollowupDisplayed;
        }
        ownerConversations.closeFollowup(followupCtx);
      }
      if(payload?.welcomeDeclined===true){
        const no=/^(?:暂时不用|暂时不需要|先不用|不用了?|不需要|不可以|取消|先取消|(?:可以[，, ]*)?先别整理(?:今天的|相册里的)?(?:照片)?|别整理(?:照片)?|暂时不整理(?:照片)?|先不整理(?:照片)?)[。！!]?$/u;
        if(!welcomeShown||typeof payload.text!=='string'||!no.test(payload.text.trim())||Object.keys(payload).some(k=>k!=='text'&&k!=='welcomeDeclined'))
          return jobJSON(res,400,{error:'请明确回复是否整理。'});
        const reply='好的，先不整理照片。';
        ownerConversations.put(thread,'chat','welcome-declined',payload.text,{reply},true,true);
        return jobJSON(res,200,{reply});
      }
      if(payload&&Object.hasOwn(payload,'attachments'))return messagePhotos.receive(req,res,payload,styleVideoDispatch,isUploadedImageTurn(payload.text,true)?styleImageDispatch:undefined);
      if(styleVideoDispatch&&payload&&!Object.hasOwn(payload,'albumJobId')&&!Object.hasOwn(payload,'catalogJobId')&&
         isReferenceVideoTurn(payload.text))return messagePhotos.referenceVideo(req,res,payload,styleVideoDispatch);
      if(payload&&!Object.hasOwn(payload,'albumJobId')&&!Object.hasOwn(payload,'catalogJobId')&&
         isUploadedImageTurn(payload.text))return messagePhotos.uploadedImage(req,res,payload,styleImageDispatch);
      const {text,albumJobId,catalogJobId,sourceAlbumJobId}=payload;
      if(thread&&(typeof text!=='string'||!text.trim()||text.length>4000))
        return jobJSON(res,400,{error:'请输入本次要处理的内容。'});
      const ownerText=thread&&text==='把这批珠宝照片按实物分组，先不要建卡'&&
        typeof payload.ownerText==='string'&&/^(?:可以(?:的)?|好(?:的)?(?:[，,、 ]*开始吧)?|行|开始吧|好啊|可以啊|好呀|没问题)[。！!]?$/u.test(payload.ownerText.trim())?
        payload.ownerText.trim():text;
      const keepRejection=(kind,id,error)=>{
        if(welcomeShown)ownerConversations.put(thread,'chat','rejected:'+kind+':'+(isAlbumJobId(id)?id:randomUUID()),ownerText,{error},true,true);
      };
      if(followupCtx&&albumFollowupAction(text)){
        const reply='现在没有可答复的同批商品卡邀请。没有处理商品卡。';
        ownerConversations.put(thread,'chat',randomUUID(),text,{reply},welcomeShown);
        return jobJSON(res,200,{reply});
      }
      if(isCatalogIntent(text)){
        const scope=routeJobScope(req);
        if(!scope)return jobJSON(res,401,{error:'请先登录演示'});
        if(albumJobId!==undefined)return jobJSON(res,409,{error:'此任务编号不可用于该请求。',code:'catalog_job_conflict'});
        if(thread&&sourceAlbumJobId===undefined&&!/(?:最新|上一批)已完成/u.test(text)){
          keepRejection('catalog',catalogJobId,'相册的新批次还没准备好，这次没有动商品卡。请等相册整理完成后再试。');
          return jobJSON(res,409,{error:'请先整理本对话的相册，或明确使用最新已完成批次。',code:'album_not_ready'});
        }
        if(sourceAlbumJobId!==undefined&&!canReadAlbum(req,sourceAlbumJobId))
          return jobJSON(res,409,{code:'album_not_ready',error:'没有可用的本会话相册批次。'});
        const {job,start,httpStatus,...failure}=albumJobs.submitCatalog(catalogJobId,scope,text,sourceAlbumJobId);
        if(!job){
          if(failure.code==='catalog_busy')keepRejection('catalog',catalogJobId,'云端有批量任务正在运行，请稍后再试。');
          if(failure.code==='album_not_ready')keepRejection('catalog',catalogJobId,'相册的新批次还没准备好，这次没有动商品卡。请等相册整理完成后再试。');
          return jobJSON(res,httpStatus??409,failure);
        }
        try{ownerConversations.put(thread,'catalog',job.id,ownerText,null,welcomeShown);return jobJSON(res,202,{job});}finally{start?.();}
      }
      if(isAlbumIntent(text)){
        const scope=routeJobScope(req);
        if(!scope)return jobJSON(res,401,{error:'请先登录演示'});
        if(catalogJobId!==undefined)return jobJSON(res,409,{error:'此任务编号不可用于该请求。',code:'album_job_conflict'});
        if(!canReadAlbum(req,albumJobId))return jobJSON(res,404,{code:'album_job_not_found',error:'未找到相册任务。'});
        const pin=await pinsForAlbum(req,albumJobId,text,thread||followupCtx);
        const {job,start,joined,...failure}=albumJobs.submit(albumJobId,scope,text,pin?.shareKey,pin?.sourcePin);
        if(!job){
          if(failure.code==='album_busy')keepRejection('album',albumJobId,'云端有整理或建卡任务正在运行，请稍后再试。');
          return jobJSON(res,409,failure);
        }
        try{
          if((start||joined)&&scope==='preview')albumReview.register(job.id,messagePhotos.getScope(req));
          ownerConversations.put(thread||followupCtx,'album',job.id,ownerText,ownerText===text?null:{fromWelcome:true},welcomeShown||ownerText!==text);
          return jobJSON(res,202,{job});
        }finally{start?.();}
      }
      if(albumJobId&&ownAlbum(req,albumJobId))
        return jobJSON(res,409,{error:'此任务编号不可用于该请求。',code:'album_job_conflict'});
      if(catalogJobId&&albumJobs.getCatalog(catalogJobId,routeJobScope(req)))
        return jobJSON(res,409,{error:'此任务编号不可用于该请求。',code:'catalog_job_conflict'});
      const turnId=thread?randomUUID():undefined;
      const {items:history}=ownerConversations.context(thread);
      ownerConversations.put(thread,'chat',turnId,text,null,welcomeShown);
      let out;
      try{out=await runOwnerAgent(String(text||""),{imageContext:imageContext(req),requestId:turnId,history});}
      catch(e){ownerConversations.settle(thread,turnId,{error:'这条消息处理失败，没有自动重跑。'});throw e;}
      if(thread)ownerConversations.settle(thread,turnId,publicChatReceipt(out));
      res.writeHead(200,{"content-type":"application/json; charset=utf-8"});return res.end(JSON.stringify(out));
    }
    if (req.method === "GET" && new URL(req.url,"http://localhost").pathname === "/gallery") { const {status,html} = await galleryPage(url.searchParams); res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control":"no-store" }); return res.end(html); }
    if (req.method === "GET" && url.pathname==="/gallery/preview") {
      const q=url.searchParams, group=q.get('group'), file=q.get('file'), batch=q.get('batch');
      const back=galleryUrl([...['group','color','material','review'].map(key=>[key,q.get('from_'+key)]),
        ['batch',q.has('from_batch')?batch:null]]);
      let src=group&&file&&(batch===null||isAlbumBatch(batch))?imageUrl(group,file,batch):'';
      if(src&&batch!==null){
        const {value:active}=await galleryJSON(path.join(albumV2Base,'分类结果.json'));
        if(active?.batchId!==batch||!Array.isArray(active.items)||!active.items.some(i=>i.group===group&&i.file===file))src='';
      }
      const body=renderImagePreview({src,back,alt:file||'相册原图'});
      res.writeHead(src?200:404,{"content-type":"text/html; charset=utf-8","cache-control":"no-store"});
      return res.end(body);
    }
    if (req.method === "GET" && url.pathname==="/gallery/image") {
      const query=url.searchParams, group=query.get("group")||"", file=query.get("file")||"";
      const batch=query.get("batch");
      const manifest=JSON.parse(await readFile(path.join(albumV2Base,"分类结果.json"),"utf8"));
      const current=Object.hasOwn(manifest,"batchId");
      if((batch!==null&&(!isAlbumBatch(batch)||batch!==manifest.batchId))||
         (current&&!isAlbumBatch(manifest.batchId))){
        res.writeHead(404);return res.end("batch not available");
      }
      const mimeType=mime[path.extname(file).toLowerCase()];
      const item=(manifest.items||[]).find(item=>item.group===group&&item.file===file);
      if(!item||!mimeType){res.writeHead(404);return res.end("image not in album");}
      const version=current?path.resolve(resultRoot,"版本",manifest.batchId):path.resolve(resultRoot);
      const target=path.resolve(version,group,file);
      if(!target.startsWith(version+path.sep)||path.basename(file)!==file||path.basename(group)!==group){
        res.writeHead(400);return res.end("invalid image path");
      }
      if(await realpath(target).catch(()=>null)!==target){res.writeHead(404);return res.end("image not available");}
      const data=await readFile(target);
      res.writeHead(200,{"content-type":mimeType,"cache-control":"no-store"});return res.end(data);
    }
    const html = await readFile(new URL("./index.html", root)); res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(html);
  } catch (e) { res.writeHead(e.statusCode||500, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ error: process.env.MVP_AUTH_REQUIRED==='1'?'本次任务暂未完成，请稍后重试。':e.message })); }
};
const protectedVideoServer=ownerVideoTls?https.createServer({cert:await readFile(ownerVideoTls.cert),
  key:await readFile(ownerVideoTls.key),minVersion:'TLSv1.2'},handleRequest):null;
export const server=http.createServer(handleRequest);
server.once('close',()=>{protectedVideoServer?.close();ownerConversations.close();albumReview.close();albumJobs.close();imageService?.close();void uploadedImages.close().catch(()=>{});messagePhotos.close();void referenceVideoWorkflow?.close().catch(()=>{});});
protectedVideoServer?.listen(ownerVideoTls.port,'127.0.0.1',()=>console.log('owner-video https://127.0.0.1:'+ownerVideoTls.port));
server.listen(port, "127.0.0.1", () => console.log(`jewelry-agent-mvp http://127.0.0.1:${server.address().port}`));
