import path from 'node:path';
import fs from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {isAlbumJobId} from './album-jobs.mjs';

const hash=v=>createHash('sha256').update(v).digest('hex');
const sha=/^[a-f0-9]{64}$/u, uuid=/^[a-f0-9-]{36}$/u;
const skip=/^(?:先跳过|暂时跳过|先跳过(?:本批|这批)?(?:商品卡)?(?:待办|待确认项|这些待确认项)?[，, ]*(?:晚点(?:再)?处理|稍后(?:再)?处理|(?:先|暂)?不处理)?|(?:晚点|稍后)(?:再)?处理(?:本批待确认)?)$/u;
const accept=/^(?:请|帮我)?(?:确认)?(?:按上次风格)?(?:用(?:这批|本批)(?:的)?(?:两张)?照片)?(?:制作|做)(?:两条|2条)(?:同风格)?视频$/u;
const decline=/^(?:不用了?|不需要|先不做|先不制作|(?:这批|本批)?(?:暂时|先)?(?:不做|别做|不用做|不制作|别制作|不生成|取消)(?:这(?:批|两条)|本批|两条)?(?:视频|短片))$/u;
const viewOnly=/^(?:我)?(?:只|仅)(?:想|要|是想)(?:先)?看(?:看)?(?:镜头|样例|分镜)(?:[，, ]*(?:先)?(?:别|不)(?:做|制作)(?:视频|短片)?)?$/u;
const strip=s=>s.trim().replace(/[。！!]$/u,'').trim();
const sku=/^[-_A-Za-z0-9]{1,80}$/u;
const factIntent=/(?:尺寸|证书|手围|珠径|长度|宽度|高度|直径)/u;
const reply=(text,extra={},httpStatus=200)=>({httpStatus,reply:text,...extra});
const skipKey=(id,preview)=>'catalog-video-'+(preview?'preview-':'')+'skip:'+id;
const renewedInviteKey=(id,preview)=>'catalog-video-'+(preview?'preview-':'')+'invite:'+id;
const freshInviteKey=(id,key)=>'catalog-video-preview-fresh:'+id+':'+key;
const choiceKey=id=>'catalog-video-choice:'+id;
const waitText='好的，已跳过，先不处理。你需要处理时再告诉我。';
const inviteText=waitText+'接下来需不需要我将今天的照片按照之前的风格给你制作成视频？';
const actionMissing='这条视频邀请已失效或不在本对话的当前批次，本次没有新增视频任务。';
const blocked={
 VIDEO_CATALOG_FRESH_APPROVAL_USED:'本批这次新片批准已使用；没有重复提交。',
 VIDEO_CATALOG_FRESH_APPROVAL_INVALID:'本对话或本批资料与新片批准不符，未提交制作。',
 VIDEO_CATALOG_PREVIEW_BUDGET_EXHAUSTED:'本批演示可用额度不足两条，未新增视频任务。',
 VIDEO_GENERATION_BUDGET_EXHAUSTED:'现有视频额度不足以受理两条，没有提交任何一条。',
 VIDEO_GENERATION_DISABLED:'视频制作未启用，没有提交任何一条。',
 VIDEO_CATALOG_AUTHORIZATION_CHANGED:'本批授权或素材有变化，没有提交任何一条。',
 VIDEO_PHOTO_NOT_AUTHORIZED:'本批照片的授权或原字节已变，没有提交任何一条。',
 VIDEO_PHOTO_IDENTITY_INVALID:'本批已核原图无法解码，没有提交任何一条。',
 VIDEO_CATALOG_PHOTOS_NOT_DISTINCT:'本批两张图解码后是同一图，未找到两件独立原图，没有提交任何一条。',
 VIDEO_CATALOG_PAIR_ALREADY_RESERVED:'本批已有两条制作名额，请回原消息查看。本次没有重复提交。',
 VIDEO_CATALOG_WORK_ALREADY_EXISTS:'有本件同风格现成作品或任务，不能冒充两条新任务；本次没有提交。'
};
function parseFact(s){
 const found=/^(?:我确认[：: ]*)?(?:货号[：: ]*)?([-_A-Za-z0-9]{1,80})(?:号)?[\s，,：:]*(.+)$/u.exec(s);
 if(!found||!sku.test(found[1]))return null;
 const v=found[2].trim();
 const size=/^(?:尺寸[\s：:]*)?((?:手围|珠径|长度|宽度|高度|直径)\s*\d{1,4}(?:[.．]\d{1,2})?\s*(?:毫米|厘米|mm|cm))$/iu.exec(v);
 const cert=/^(?:证书[\s：:]*)?(有证书|无证书|没有证书|没证书)$/u.exec(v);
 if(size)return {token:found[1],field:'size',value:size[1].normalize('NFKC')};
 if(cert)return {token:found[1],field:'certificate',value:cert[1]==='有证书'?'有证书':'无证书'};
 return null;
}
function skuMatches(full,token){
 return full.toUpperCase()===token.toUpperCase()||
  /^\d+$/u.test(token)&&full.toUpperCase()==='DEMO'+token;
}
function safeName(s){
 return typeof s==='string'&&s.length>0&&s.length<=80&&!/[\x00-\x1f<>]/u.test(s)?s:null;
}

// Explicit server registration ties an already verified historical style decision and
// permitted source pins to one exact catalogue task. No default or latest-album fallback.
export function openCatalogFollowupVideo({ownerConversations:ledger,albumJobs,workflow,grants,previewGrants=[],freshApproval=null,
 conversationStyle=null,currentCatalogAlbum,readCatalogVideoSources,albumPublicationLocked,resultRoot,mime}){
 if(!Array.isArray(grants)||!Array.isArray(previewGrants))throw Error('INVALID_CATALOG_VIDEO_GRANTS');
 if(freshApproval!==null&&(!sha.test(freshApproval?.approvalKey||'')||!sha.test(freshApproval.scope||'')||
    !isAlbumJobId(freshApproval.catalogJobId)||!/^[a-f0-9]{32}$/u.test(freshApproval.batchId||'')||
    !sha.test(freshApproval.revision||'')||!sha.test(freshApproval.referenceRecipeSha256||'')||
    !Array.isArray(freshApproval.photos)||freshApproval.photos.length!==2||
    freshApproval.photos.some((p,i)=>p?.sku!==['DEMO154','DEMO163'][i]||!sha.test(p?.sha256||'')||p.purpose!=='catalog_video_pair')||
    freshApproval.photos[0].sha256===freshApproval.photos[1].sha256||!Array.isArray(freshApproval.confirmedStyles)||
    freshApproval.confirmedStyles.length!==1||!sha.test(freshApproval.confirmedStyles[0]?.referenceSha256||'')))
   throw Error('INVALID_CATALOG_FRESH_APPROVAL');
 const pref=conversationStyle?.preferredBatch,origin=conversationStyle?.preferredSource;
 const validOrigin=()=>origin&&typeof origin.sourceRoot==='string'&&path.isAbsolute(origin.sourceRoot)&&
  !/[\x00-\x1f]/u.test(origin.sourceRoot)&&Object.keys(origin).every(k=>k==='sourceRoot'||k==='photos')&&
  Array.isArray(origin.photos)&&origin.photos.length===2&&origin.photos.every(p=>p&&typeof p.sku==='string'&&sku.test(p.sku)&&
   typeof p.sha256==='string'&&sha.test(p.sha256)&&Object.keys(p).every(k=>k==='sku'||k==='sha256'))&&
  new Set(origin.photos.map(p=>p.sku.toUpperCase())).size===2&&origin.photos[0].sha256!==origin.photos[1].sha256;
 if(conversationStyle!==null&&(!/^[A-Za-z0-9_-]{1,100}$/u.test(conversationStyle.referenceId||'')||
    !sha.test(conversationStyle.referenceSha256||'')||!sha.test(conversationStyle.referenceRecipeSha256||'')||
    !/^[A-Za-z0-9_-]{1,100}$/u.test(conversationStyle.confirmationRef||'')||
    Object.keys(conversationStyle).some(k=>!['referenceId','referenceSha256','referenceRecipeSha256','confirmationRef','preferredBatch','preferredSource'].includes(k))||(origin!==undefined&&!validOrigin())||
    (pref!==undefined&&(!/^[a-f0-9]{32}$/u.test(pref?.batchId||'')||!Array.isArray(pref.skus)||pref.skus.length!==2||
     pref.skus.some(s=>typeof s!=='string'||!sku.test(s))||new Set(pref.skus).size!==2))))
  throw Error('INVALID_CATALOG_CONVERSATION_STYLE');
 const type=(preview,kind)=>(preview?'preview_':'')+kind;
 const laneIsPreview=saved=>saved?.type?.startsWith('preview_')===true;
 const latest=(ctx,scope)=>{
  const id=ledger.latestCatalog(ctx);
  return isAlbumJobId(id)?albumJobs.getCatalog(id,scope):null;
 };
 function ownerTarget(ctx,scope){
  const job=latest(ctx,scope),pin=!albumPublicationLocked()&&currentCatalogAlbum();
  if(job?.status!=='completed'||pin?.batchId!==job.batchId||!albumJobs.getCatalog(job.id,scope,pin))return null;
  return {job:job.id,batch:pin.batchId,revision:pin.revision};
 }
 function previewRows(job,batch,revision){
  const pinned=previewGrants.filter(r=>r?.batchId===batch&&r.revision===revision);
  const exact=pinned.filter(r=>r.catalogJobId===job);
  return exact.length?exact:pinned.filter(r=>!Object.hasOwn(r,'catalogJobId'));
 }
 function previewTarget(ctx,scope){
  const pin=ownerTarget(ctx,scope);
  return !!pin&&(previewRows(pin.job,pin.batch,pin.revision).length===1||
   freshApproval?.batchId===pin.batch&&freshApproval.revision===pin.revision&&
   freshApproval.catalogJobId===pin.job&&freshApproval.scope===scope);
 }
 function activeEntry(ctx,id,preview){
  if(!id)return {};
  if(preview&&freshApproval?.catalogJobId===id&&freshApproval.scope===ctx?.scope){
   const key=freshInviteKey(id,freshApproval.approvalKey);
   return {key,data:ledger.chatPayload(ctx,key),fresh:true};
  }
  const key=renewedInviteKey(id,preview),recent=ledger.chatPayload(ctx,key),skip=skipKey(id,preview);
  return recent?{key,data:recent}:{key:skip,data:ledger.chatPayload(ctx,skip)};
 }
 function selection(job,scope,preview){
  const pin=!albumPublicationLocked()&&currentCatalogAlbum();
  if(!pin||pin.batchId!==job?.batchId||!albumJobs.getCatalog(job.id,scope,pin))return {code:'缺本批可核的两张授权照片及上次确认的风格。'};
  const fresh=preview&&freshApproval&&(freshApproval.batchId===pin.batchId||
   freshApproval.catalogJobId===job.id&&freshApproval.scope===scope);
  if(fresh&&(freshApproval.scope!==scope||freshApproval.catalogJobId!==job.id||
     freshApproval.batchId!==pin.batchId||freshApproval.revision!==pin.revision))
   return {code:'本对话不是本批新片批准绑定的当前任务，未提交制作。'};
  const rows=fresh?[freshApproval]:preview?previewRows(job.id,pin.batchId,pin.revision):
   grants.filter(r=>r?.catalogJobId===job.id&&r.batchId===pin.batchId&&r.revision===pin.revision);
  if(rows.length!==1)return {code:rows.length?'本批的素材或上次风格记录不止一份，请先明确。':'还缺本批两张授权照片或唯一的上次已确认风格记录。'};
  const grant=rows[0],styles=grant.confirmedStyles;
  const style=Array.isArray(styles)&&styles.length===1?styles[0]:null;
  const name=style&&sha.test(style.referenceSha256||'')&&
   /^[A-Za-z0-9_-]{1,100}$/u.test(style.confirmationRef||'')&&workflow?.catalogStyle(style.referenceId,style.referenceSha256,fresh?freshApproval.referenceRecipeSha256:undefined);
  if(!name)return {code:'还缺唯一、可核且仍可用的上次已确认风格。'};
  const allow=grant.photos, bound=readCatalogVideoSources({batchId:pin.batchId,total:pin.fileCount,revision:pin.revision});
  if(!Array.isArray(allow)||allow.length!==2||!bound||
     allow.some(p=>!p||typeof p.sku!=='string'||!sku.test(p.sku)||!sha.test(p.sha256||'')||
      !safeName(p.file)||p.purpose!=='catalog_video_pair')||
     new Set(allow.map(p=>p.sku)).size!==2||new Set(allow.map(p=>p.sha256)).size!==2)
    return {code:'还缺两张确属本批、已授权用于视频的照片。'};
  const photos=[];
  for(const p of allow){
   const current=bound.filter(r=>r.sku===p.sku&&r.file===p.file&&r.sha256===p.sha256);
   if(current.length!==1)return {code:'本批照片的商品归属或字节版本需要复核。'};
   const r=current[0];
   const photo=pinnedPhoto(pin,r);
   if(!photo)return {code:'本批授权照片不可读，或原字节已变。'};
   photos.push(photo);
  }
  const extra=fresh?{freshApprovalKey:freshApproval.approvalKey}:{};
  const fingerprint=hash(JSON.stringify([job.id,pin.revision,style.referenceId,style.referenceSha256,style.confirmationRef,photos,
   ...(preview?['preview',scope]:[]),...(fresh?['fresh-154-163-v1',extra.freshApprovalKey,freshApproval.referenceRecipeSha256]:[])]));
  return {fingerprint,photos,referenceId:style.referenceId,referenceSha256:style.referenceSha256,styleName:name,...extra};
 }
 function pinnedPhoto(pin,r){
  if(typeof r.group!=='string'||typeof r.file!=='string'||![r.group,r.file].every(v=>/^[^/\\:\x00-\x1f]+$/u.test(v)&&v!=='.'&&v!=='..'))return null;
  const media=mime[path.extname(r.file).toLowerCase()],file=path.resolve(resultRoot,'版本',pin.batchId,r.group,r.file);
  try{
   const real=fs.realpathSync(file),stat=fs.statSync(real);
   if(!media||path.relative(file,real)!==''||!stat.isFile()||stat.size<1||stat.size>30*1024**2||
      hash(fs.readFileSync(real))!==r.sha256)return null;
  }catch{return null;}
  return {sku:r.sku,path:file,sha256:r.sha256,mimeType:media,name:safeName(r.name)};
 }
 function conversationSelection(ctx,scope){
  const key=ownerTarget(ctx,scope),pin=currentCatalogAlbum({includeSource:!!origin});
  if(!key||pin?.batchId!==key.batch||pin.revision!==key.revision)return {code:'本批照片版本需要复核。'};
  const s=conversationStyle;
  if(!s||!workflow?.catalogStyle(s.referenceId,s.referenceSha256,s.referenceRecipeSha256))
   return {code:'本店缺少可核且已确认的参考视频风格。'};
  const rows=readCatalogVideoSources({batchId:pin.batchId,total:pin.fileCount,revision:pin.revision});
  if(origin&&!pin.sourceRoot)return {code:'当前相册缺少可核的发布来源，请先核对是否为已登记演示。'};
  const demoSource=!!origin&&path.relative(origin.sourceRoot,pin.sourceRoot)==='';
  let selected;
  if(demoSource){
   if(!rows)return {code:'本演示的当前已核原图绑定缺失或存在冲突，请核对本批清单。'};
   selected=[];
   for(const p of origin.photos){
    const matches=rows.filter(r=>r.sku===p.sku&&r.sha256===p.sha256);
    if(matches.length>1||rows.some(r=>r.sha256===p.sha256&&r.sku!==p.sku))
     return {code:'本演示 '+p.sku+' 的已核货号与原图存在绑定冲突。'};
    if(!matches.length)return {code:rows.some(r=>r.sku===p.sku)?
     '本演示 '+p.sku+' 的已核原图 SHA 已变更。':'本演示缺少指定已核原图 '+p.sku+'。'};
    selected.push(matches[0]);
   }
  }else{
   const candidates=(rows||[]).filter(r=>typeof r.sku==='string'&&sku.test(r.sku)&&sha.test(r.sha256||''))
    .sort((a,b)=>a.sku.localeCompare(b.sku)||a.file.localeCompare(b.file));
   const preferred=!origin&&pref?.batchId===pin.batchId?pref.skus:null;
   const first=preferred?candidates.find(r=>r.sku===preferred[0]):candidates[0];
   const second=first&&candidates.find(r=>r.sku.toUpperCase()!==first.sku.toUpperCase()&&r.sha256!==first.sha256&&
    (!preferred||r.sku===preferred[1]));
   if(!first||!second)return {code:'本批缺少两件不同商品各自已核的原图。'};
   selected=[first,second];
  }
  const photos=selected.map(r=>pinnedPhoto(pin,r)),invalid=photos.indexOf(null);
  if(invalid>=0)return {code:demoSource?'本演示 '+selected[invalid].sku+' 的已核原图字节已变更或不可读。':'本批已核原图不可读，或原字节已变。'};
  const {referenceId,referenceSha256}=s;
  return {conversationPair:true,photos,referenceId,referenceSha256,
   fingerprint:hash(JSON.stringify([key,s.referenceRecipeSha256,s.confirmationRef,referenceId,referenceSha256,photos]))};
 }
 function legacyDeliveryInvite(ctx,scope){
  if(!freshApproval||ctx?.scope!==scope||scope!==freshApproval.scope)return null;
  const pin=ownerTarget(ctx,scope);
  if(pin?.job!==freshApproval.catalogJobId||pin.batch!==freshApproval.batchId||pin.revision!==freshApproval.revision)return null;
  const legacy=activeEntry(ctx,pin.job,true).data?._catalogVideo?.id;
  const choice=ledger.read(ctx.owner,ctx).turns.findLast(t=>{
   const s=t.data?._catalogVideo;
   return s?.type==='preview_choice'&&s.inquiry&&s.jobId===pin.job&&s.batchId===pin.batch&&
    s.revision===pin.revision&&s.freshApprovalKey===freshApproval.approvalKey&&
    deliveryPair(workflow?.catalogPair(scope,s.id,true));
  });
  return choice?.data._catalogVideo.id||legacy||null;
 }
 function deliveryPair(pair){
  return pair?.length===2&&pair.every(j=>sku.test(j?.sku||''))&&pair[0].sku!==pair[1].sku&&
   pair[0].id!==pair[1].id&&pair.every(j=>uuid.test(j.id)&&!j.reused&&j.statusUrl==='/style-video/catalog-preview/status/'+j.id);
 }
 async function playable(job,scope){
  if(job.status!=='ready'||job.mediaUrl!=='/style-video/catalog-preview/media/'+job.id)return false;
  let code,headers;
  try{
   await workflow.handleHttp({method:'HEAD',headers:{}},{writeHead(c,h){code=c;headers=h;},end(){}},
    new URL(job.mediaUrl,'http://localhost'),{scope,preview:true,previewConversation:true});
   return code===200&&headers?.['Content-Type']==='video/mp4'&&Number(headers['Content-Length'])>12;
  }catch{return false;}
 }
 function deliveryInvite(ctx,scope,preview,conversationPreview){
  if(conversationPreview&&ctx?.scope===scope){
   const latest=ledger.read(ctx.owner,ctx).turns.findLast(t=>{
    const s=t.data?._catalogVideo;
    return s?.conversationPair&&deliveryPair(workflow?.catalogPair(scope,s.id,true));
   });
   if(latest)return latest.data._catalogVideo.id;
  }
  return preview?legacyDeliveryInvite(ctx,scope):null;
 }
 async function feedback(ctx,scope,preview,s,conversationPreview){
  const invite=deliveryInvite(ctx,scope,preview,conversationPreview);
  const pair=invite&&workflow?.catalogPair(scope,invite,true);
  const short=/^(?:[-_A-Za-z0-9]{1,80}\s*号?|第\s*[一二12]\s*条)(?:[\s，、,：:]*第?\s*\d{1,4}(?:\.\d+)?\s*秒)?$/iu.test(s);
  const last=invite&&(short||s==='可以')?ledger.read(ctx.owner,ctx).turns.at(-1):null;
  const awaiting=last?.data?.catalogVideoFeedback?.state==='clarify'&&last.data._catalogVideoFeedbackInvite===invite;
  const continueClarify=short&&awaiting;
  const remember=data=>{ledger.put(ctx,'chat','catalog-video-feedback:'+randomUUID(),s,data);return reply(data.reply,
   data.catalogVideoFeedback?{catalogVideoFeedback:data.catalogVideoFeedback}:{});};
  if(s==='可以'&&last?.data?.catalogVideoFeedback){
   const text='可以先把修改意见说清楚。这里还没有确认新的制作，没有提交任务。';
   return awaiting?remember({reply:text}):reply(text);
  }
  const timePattern=/第?\s*(\d{1,4}(?:\.\d+)?)\s*秒/u,seconds=timePattern.exec(s);
  const explicitVideo=/(?:视频|短片|成片)/u.test(s)||!!seconds;
  const deictic=/(?:本轮|这条|那条|这段|那段|第\s*[一二12]\s*条)/u.test(s);
  const nonVideo=/(?:商品卡|商品资料|订单|价格|报价|库存|产地|材质|证书|尺寸|照片|图片|相册)/u.test(s);
  const goods=[...s.matchAll(/(?<![-_A-Za-z0-9])((?:DEMO\s*\d+|[A-Za-z][-_A-Za-z0-9]{0,79}|\d{2,}))(?![-_A-Za-z0-9]|\s*秒)(?:\s*号)?/giu)]
   .map(m=>m[1].replace(/\s+/gu,''));
  const targetsBySku=goods.flatMap(t=>(pair||[]).filter(j=>skuMatches(j.sku,t)).map(j=>j.sku));
  if(!continueClarify&&(/(?:全新(?:的)?(?:视频|短片)|另(?:做|拍|制作|生成)(?:一条|一个)?(?:新(?:的)?)?(?:视频|短片)|(?:制作|生成|拍|做)(?:一条|一个)?新(?:的)?(?:视频|短片))/u.test(s)||
     !/(?:想(?:要)?改|改成|改一下|改改|修改|重做|重剪|重(?:新)?(?:生成|制作)|调整|帮我修|修一下)/u.test(s)||
     (!explicitVideo&&nonVideo)||
     !(deictic||explicitVideo&&(invite||!!seconds)||targetsBySku.length>0||goods.some(x=>skuMatches('DEMO154',x)||skuMatches('DEMO163',x))||
       invite&&/^(?:小珠[，, ]*)?(?:请)?帮我修(?:一下)?$/u.test(s))))return null;
  // Editing an existing delivery never falls through to a make-video action.
  if(!deliveryPair(pair))return reply('请回到本轮视频交付的原对话再说想改哪里。没有提交制作。');
  const slots=[...s.matchAll(/第\s*([一二12])\s*条/gu)].map(m=>pair[m[1]==='一'||m[1]==='1'?0:1].sku);
  const targets=[...new Set([...targetsBySku,...slots])];
  const job=targets.length===1&&goods.every(t=>skuMatches(targets[0],t))?pair.find(x=>x.sku===targets[0]):null;
  const label=id=>/^DEMO\d+$/iu.test(id)?id.slice(4)+' 号':id;
  const available=await Promise.all((job?[job]:pair).map(j=>playable(j,scope)));
  if(continueClarify&&!ledger.isLatestTurn(ctx,last.id))
   return reply('这次澄清已不是上一条消息，请重新说想改哪里。没有提交制作。');
  if(deliveryInvite(ctx,scope,preview,conversationPreview)!==invite||!available.some(Boolean)){
   const text='这条本轮视频现在还不可查看。请回原对话查看状态；没有提交制作。';
   return continueClarify?remember({reply:text}):reply(text);
  }
  const time=seconds||(continueClarify?timePattern.exec(last.text):null);
  const second=time?Number(time[1]):null;
  const data=job?{reply:'收到，'+label(job.sku)+(second===null?'':'第 '+second+' 秒')+
    '。你想具体改哪里？我可以先帮你看看怎么改；没有改片或提交制作。',
   catalogVideoFeedback:{state:'bound',sku:job.sku,jobId:job.id,second}}:
   {reply:'你想改本轮哪一条，'+label(pair[0].sku)+'还是 '+label(pair[1].sku)+'？也可以告诉我大概第几秒。没有提交制作。',
    catalogVideoFeedback:{state:'clarify'},_catalogVideoFeedbackInvite:invite};
  return remember(data);
 }
 const lastTurn=ctx=>ctx?ledger.read(ctx.owner,ctx).turns.at(-1):null;
 function currentInquiry(ctx,scope,saved){
  if(!saved||ctx?.scope!==scope||saved.scope!==scope||saved.shortReplyClosed||saved.expiresAt<=Date.now())return false;
  const pin=ownerTarget(ctx,scope);
  return pin?.job===saved.jobId&&pin.batch===saved.batchId&&pin.revision===saved.revision;
 }
 function closeInquiry(ctx,scope){
  const last=lastTurn(ctx),saved=last?.data?._catalogVideo;
  if(saved?.type==='preview_inquiry'&&saved.scope===scope&&!saved.shortReplyClosed)
   ledger.settle(ctx,last.id,{...last.data,_catalogVideo:{...saved,shortReplyClosed:true}});
 }
 async function reserveChoice(ctx,key,scope,job,active,pinned,state,preview,recheck){
  try{
   await workflow.reserveCatalogPair({scope,inviteId:active.id,batchId:job.batchId,preview,...pinned,recheck});
   ledger.settle(ctx,key,{reply:'两条视频任务已受理。',_catalogVideo:{...state,state:'accepted'}});
  }catch(e){
   const reason=state.inquiry&&e?.code==='VIDEO_REFERENCE_CHANGED'?'本批已确认参考视频的原字节不可核，没有提交制作。':blocked[e?.code];
   ledger.settle(ctx,key,{reply:reason||'未能受理本批两条视频；没有自动重试。请查看原回执。',
    _catalogVideo:{...state,state:'blocked'}});
  }
  return ledger.chatPayload(ctx,key);
 }
 async function inquiryTurn(ctx,scope,job,s,allowShortReply,proof,outgoing,decision,allowPendingSkip){
  if(!ctx||ctx.scope!==scope)return null;
  const last=lastTurn(ctx),active=last?.data?._catalogVideo;
  const save=(key,data)=>{ledger.put(ctx,'chat',key,s,data);return ledger.chatPayload(ctx,key);};
  if(decision&&decision.anchor!==last?.id)return reply(actionMissing);
  const yes=decision?.act==='accept'||(!decision&&s==='可以'&&allowShortReply);
  const no=decision?['decline','defer'].includes(decision.act):decline.test(s);
  if((decision?.act==='skip'||!decision&&allowPendingSkip&&skip.test(s))&&job?.status==='completed'){
   const pending=albumJobs.catalogTaskDetails(job,scope,proof);
   if(!pending)return reply('本任务的原待确认清单暂不可核；没有改卡或查找别批照片。');
   if(!pending.itemCount)return reply(waitText+'本批无待确认项，不发视频邀请。');
   const pin=ownerTarget(ctx,scope);
   if(!pin)return reply(waitText+'商品卡不再对应当前批次版本，请回到当前商品卡。');
   if(active?.type==='preview_inquiry'&&currentInquiry(ctx,scope,active))return outgoing({...last.data,replayed:true});
   const id=randomUUID();
   return outgoing(save('catalog-video-inquiry:'+id,{reply:inviteText,_catalogVideo:{
    type:'preview_inquiry',id,scope,jobId:pin.job,batchId:pin.batch,revision:pin.revision,expiresAt:Date.now()+15*60*1000
   }}));
  }
  if(yes&&active?.type==='preview_choice'&&active.inquiry)
   return outgoing({...last.data,replayed:true});
  if(active?.type!=='preview_inquiry'||!(yes||no))return null;
  const key=choiceKey(active.id);
  const state={type:'preview_choice',id:active.id,inquiry:true,jobId:active.jobId,batchId:active.batchId,revision:active.revision};
  const stop=text=>outgoing(save(key,{reply:text,_catalogVideo:{...state,state:'blocked'}}));
  if(!currentInquiry(ctx,scope,active)||decision&&!Number.isSafeInteger(active.shownAt))return stop(actionMissing);
  if(no)return outgoing(save(key,{reply:'好的，不制作本批视频。商品卡待办仍保留。',_catalogVideo:{...state,state:'declined'}}));
  if(!albumJobs.catalogTaskDetails(job,scope,proof)?.itemCount)return stop('本批待办已处理或暂不可核，没有提交制作。');
  const pinned=conversationSelection(ctx,scope);
  if(!pinned.fingerprint)return stop(pinned.code+'没有提交制作。');
  if(!ledger.isLatestTurn(ctx,last.id))return reply(actionMissing);
  const starting={...state,state:'starting',conversationPair:true};
  save(key,{reply:'正在受理本批两条视频。',_catalogVideo:starting});
  return outgoing(await reserveChoice(ctx,key,scope,job,active,pinned,starting,true,()=>
   currentInquiry(ctx,scope,active)&&ledger.isLatestTurn(ctx,key)&&
   !!albumJobs.catalogTaskDetails(job,scope,proof)?.itemCount&&conversationSelection(ctx,scope).fingerprint===pinned.fingerprint));
 }
 const currentInvite=(ctx,scope,saved)=>saved&&saved.expiresAt>Date.now()&&latest(ctx,scope)?.id===saved.jobId;
 function view(ctx,scope,owner,data,preview=false,previewActor=preview){
  if(!data)return null;
  const {_catalogVideo:saved,_catalogVideoFeedbackInvite,...out}=data;
  if(!saved)return out;
  const publicLane=laneIsPreview(saved),actor=publicLane?(saved.conversationPair?previewActor:preview):owner;
  const pair=actor&&saved.type===type(publicLane,'choice')&&workflow?.catalogPair(scope,saved.id,publicLane);
  if(saved.type===type(publicLane,'choice')){
   if(pair){
    const delivery=publicLane&&deliveryPair(pair)&&(saved.conversationPair||legacyDeliveryInvite(ctx,scope)===saved.id);
    return {...out,catalogVideo:{state:'accepted',jobs:pair,...(delivery?{delivery:true}:{})},
     reply:pair.every(j=>j.status==='failed'&&j.stage==='reference_prepare')?'参考视频暂时读不到，这两条还没开始制作。':delivery?(pair.some(j=>j.status==='processing')?'正在做视频':'本轮视频状态见下方。'):
      '同一批的两条视频任务已受理。任务状态见下方；已受理不代表成片。'};
   }
   return {...out,catalogVideo:{state:saved.state==='starting'?'uncertain':saved.state},
    ...(saved.state==='starting'?{reply:'未取得这次制作受理回执。请查看原消息；没有自动重发。'}:{})};
  }
  if(saved.type==='preview_inquiry'){
   const consumed=ledger.chatPayload(ctx,choiceKey(saved.id));
   const usable=previewActor&&!consumed&&ledger.isLatestTurn(ctx,'catalog-video-inquiry:'+saved.id)&&currentInquiry(ctx,scope,saved);
   return {...out,catalogVideo:{state:usable?'invited':consumed?'closed':'expired',...(usable?{replyOnly:true,presentationId:saved.id}:{})}};
  }
  if(saved.type!==type(publicLane,'invite'))return {...out,catalogVideo:{state:'needs_input'}};
  const choice=ledger.chatPayload(ctx,choiceKey(saved.id));
  const job=currentInvite(ctx,scope,saved)&&latest(ctx,scope);
  const usable=actor&&job&&!choice&&(!publicLane||!saved.shortReplyClosed&&ledger.isLatestTurn(ctx,activeEntry(ctx,saved.jobId,true).key))&&
   selection(job,scope,publicLane).fingerprint===saved.fingerprint;
  return {...out,catalogVideo:{state:usable?'invited':choice?'closed':'expired',
   ...(usable?(publicLane?{replyOnly:true}:{inviteId:saved.id}):{})}};
 }
 function restore(ctx,scope,owner,turns,preview=false,previewActor=preview){
  return turns.map(t=>t.kind==='chat'&&t.data?{...t,data:view(ctx,scope,owner,t.data,preview,previewActor)}:t);
 }
 function markInquiryShown(ctx,scope,id){
  const last=lastTurn(ctx),saved=last?.data?._catalogVideo;
  if(saved?.type!=='preview_inquiry'||saved.id!==id||!currentInquiry(ctx,scope,saved)||
     ledger.chatPayload(ctx,choiceKey(id)))return false;
  if(!saved.shownAt)ledger.settle(ctx,last.id,{...last.data,_catalogVideo:{...saved,shownAt:Date.now()}});
  return true;
 }
 function noteDifferentTurn(ctx,scope){
  closeInquiry(ctx,scope);
  const id=latest(ctx,scope)?.id;
  for(const publicLane of [false,true]){
   const {key,data}=activeEntry(ctx,id,publicLane),saved=data?._catalogVideo;
   // Some handled turns (like a request to see only the shots) add no chat row.
   if(key&&saved?.type===type(publicLane,'invite')&&!saved.shortReplyClosed&&ledger.isLatestTurn(ctx,key))
    ledger.settle(ctx,key,{...data,_catalogVideo:{...saved,shortReplyClosed:true}});
  }
 }
 async function chat({ctx,scope,owner,preview=false,conversationPreview=preview,text,action,proof,allowShortReply=true,allowInquiryShortReply=allowShortReply,factsOwner=owner,approvalStillValid=()=>true,decision,allowPendingSkip=true}){
  if(typeof text!=='string'||text.length>4000)return action===undefined?null:reply(actionMissing,{},400);
  const s=strip(text),job=latest(ctx,scope);
  const pendingDecision=decision?.act==='skip';
  if(pendingDecision&&(action!==undefined||job?.id!==decision.anchor||!ledger.isLatestTurn(ctx,decision.anchor)||!ownerTarget(ctx,scope)))
   return reply(actionMissing,{},409);
  const skipPending=pendingDecision||!decision&&allowPendingSkip&&skip.test(s);
  if(action===undefined&&!pendingDecision&&!skip.test(s)){
   const handled=await feedback(ctx,scope,preview,s,conversationPreview);
   if(handled){if(conversationPreview&&s!=='可以')closeInquiry(ctx,scope);return handled;}
  }
  const publicLane=preview&&!owner,actor=owner||preview,inviteKind=type(publicLane,'invite'),choiceKind=type(publicLane,'choice');
  const {key:invitationRow,data:stored,fresh:targetApproval}=activeEntry(ctx,job?.id,publicLane);
  const active=stored?._catalogVideo;
  const save=(key,data)=>{ledger.put(ctx,'chat',key,text,data);return ledger.chatPayload(ctx,key);};
  const outgoing=data=>({...view(ctx,scope,owner,data,preview,conversationPreview),httpStatus:200});
  if(conversationPreview&&!owner&&action===undefined){
   const inquiry=await inquiryTurn(ctx,scope,job,decision?text:s,allowInquiryShortReply,proof,outgoing,decision,allowPendingSkip);
   if(inquiry)return inquiry;
  }
  if(decision&&!pendingDecision)return reply(actionMissing);
  let shortPin=null;
  if(action===undefined&&s==='可以'&&allowShortReply&&actor&&active?.type===inviteKind){
   const key=choiceKey(active.id), prior=ledger.chatPayload(ctx,key);
   if(prior?._catalogVideo?.viaShortReply===true&&ledger.isLatestTurn(ctx,key))
    return outgoing({...prior,replayed:true});
   if(!prior&&!active.shortReplyClosed&&ledger.isLatestTurn(ctx,invitationRow)&&currentInvite(ctx,scope,active)){
    const pin=selection(job,scope,publicLane);
    if(pin.fingerprint===active.fingerprint)shortPin=pin;
    else if(targetApproval||publicLane&&freshApproval?.batchId===job?.batchId)return reply(actionMissing);
   }
  }
  if(action!==undefined||shortPin||active&&(owner&&accept.test(s)||actor&&decline.test(s))){
   if(!actor||!active||active.type!==inviteKind||publicLane&&action!==undefined||
      action!==undefined&&(!action||Object.keys(action).join(',')!=='inviteId'||!uuid.test(action.inviteId||'')||action.inviteId!==active.id))
    return reply(actionMissing,{},409);
   if(!shortPin&&!accept.test(s)&&!decline.test(s))return reply('请明确选择是否用本批照片制作两条视频；没有提交任务。',{},422);
   const key=choiceKey(active.id),old=ledger.chatPayload(ctx,key);
   if(old)return outgoing(old);
   if(!currentInvite(ctx,scope,active))return reply(actionMissing,{},409);
   if(decline.test(s))return outgoing(save(key,{reply:'好的，不制作本批视频。商品卡待办仍保留。',_catalogVideo:{type:choiceKind,id:active.id,state:'declined'}}));
   const pinned=shortPin||selection(job,scope,publicLane);
   if(pinned.fingerprint!==active.fingerprint)return reply(actionMissing,{},409);
   const state={type:choiceKind,id:active.id,state:'starting',...(shortPin?{viaShortReply:true}:{})};
   save(key,{reply:'正在受理本批两条视频。',_catalogVideo:state});
   return outgoing(await reserveChoice(ctx,key,scope,job,active,pinned,state,publicLane,()=>
    approvalStillValid()&&!!currentInvite(ctx,scope,active)&&selection(job,scope,publicLane).fingerprint===active.fingerprint));
  }
  if((actor||conversationPreview)&&s&&!pendingDecision&&!skip.test(s))noteDifferentTurn(ctx,scope);
  // An explicit pair-shaped request must not fall through to the single-video agent.
  if(accept.test(s))return reply('还没有当前批次的有效视频邀请，没有提交视频。请回本批商品卡待办。');
  const isFact=!pendingDecision&&factIntent.test(s)&&/^(?:(?:我确认|核实|确认|货号|尺寸|证书|手围|珠径)|[-_A-Za-z0-9]{1,80}(?:号)?[\s，,：:]*(?:尺寸|证书|手围|珠径|长度|宽度|高度|直径|有证书|无证书|没有证书|没证书))/u.test(s);
  if(!job||job.status!=='completed'){
   if(isFact)return reply('请回到本批已完成商品卡的原对话，明确一项资料。没有改卡。',{},409);
   if(skip.test(s)&&!ledger.followup(ctx))return reply('请回到本批已完成商品卡的原消息再跳过待办；没有改卡或提交视频。');
   return null;
  }
  if(active&&viewOnly.test(s))return reply('可查看现有镜头或样例；本轮没有提交制作。');
  if(skipPending){
   const pending=albumJobs.catalogTaskDetails(job,scope,proof);
   if(!pending)return reply('本任务的原待确认清单暂不可核；没有改卡或查找别批照片。');
   const key=targetApproval?invitationRow:skipKey(job.id,publicLane);
   if(active?.type===inviteKind)return outgoing({...stored,replayed:true});
   let choice=pending.itemCount&&actor?selection(job,scope,publicLane):
    {code:actor?'本批无待确认项，不发视频邀请。':'当前对话未开放本批视频制作。'};
   if(choice.freshApprovalKey&&workflow?.catalogFreshUsed(choice.freshApprovalKey))
    choice={code:blocked.VIDEO_CATALOG_FRESH_APPROVAL_USED};
   if(publicLane&&choice.fingerprint&&!workflow?.catalogPreviewBudget())
    choice={code:'本批公开演示未启用制作或剩余额度不足两条。'};
   const data=choice.fingerprint?
    {reply:inviteText,_catalogVideo:{type:inviteKind,jobId:job.id,batchId:job.batchId,id:randomUUID(),fingerprint:choice.fingerprint,expiresAt:Date.now()+15*60*1000}}:
    {reply:waitText+choice.code,_catalogVideo:{type:type(publicLane,'missing')}};
   if(targetApproval&&!choice.fingerprint){
    // A no-budget/no-source receipt is not an invitation slot and must not age a later invitation.
    const missing=key+':missing',old=ledger.chatPayload(ctx,missing);
    if(!old)return outgoing(save(missing,data));
    if(old.reply!==data.reply)ledger.settle(ctx,missing,data);
    return outgoing({...ledger.chatPayload(ctx,missing),replayed:true});
   }
   // A new explicit skip after authorization gets its own current turn; keep the earlier public receipt.
   if(stored&&choice.fingerprint)return outgoing(save(renewedInviteKey(job.id,publicLane),data));
   if(!stored)save(key,data);
   else if(stored.reply!==data.reply)ledger.settle(ctx,key,data);
   return outgoing({...ledger.chatPayload(ctx,key),replayed:!!stored});
  }
  if(/^(?:这批|本批)?(?:全部|一键|都|全)确认(?:商品卡|待办)?$/u.test(s))return reply('每次只核实本批一个货号的一项资料；没有改卡。',{},422);
  if(!isFact)return null;
  // Questions and speculative values are never interpreted as a confirmation.
  const entry=parseFact(s);
  const clarify='请给本批一个确切货号及一项资料：尺寸需注明手围、珠径等类型和厘米或毫米；证书需明确有或无。没有改卡。';
  if(!factsOwner)return reply('此处只可查看待办。需要原任务会话中的已登录店主明确确认；没有改卡。',{},403);
  if(!entry)return reply(clarify,{},422);
  const requestId=hash(JSON.stringify([job.id,entry.token.toUpperCase(),entry.field,entry.value])).slice(0,32);
  const key='catalog-fact:'+requestId;
  const prior=ledger.chatPayload(ctx,key);
  if(prior){
   const fresh=albumJobs.catalogConfirmationSummary(job,scope,proof);
   return reply(prior.reply,{catalogConfirmation:fresh,catalogReceiptJobId:job.id,replayed:true});
  }
  const pending=albumJobs.catalogTaskDetails(job,scope,proof);
  const matches=pending?.products.filter(p=>skuMatches(p.sku,entry.token))||[];
  if(matches.length!==1||!matches[0].items.some(i=>i.field===entry.field))return reply(clarify,{},422);
  const result=albumJobs.confirmCatalogFact(scope,{jobId:job.id,batchId:job.batchId,requestId,
   sku:matches[0].sku,field:entry.field,value:entry.value});
  if(!result.catalogFact)return reply(result.error||clarify,{},result.httpStatus||409);
  const {catalogFact:fact,catalogConfirmation}=result;
  const data={reply:'已记录 '+fact.sku+' 的'+(fact.field==='size'?'尺寸':'证书')+'：'+fact.value+'。其余待办保留。',
   catalogConfirmation,catalogReceiptJobId:job.id};
  return outgoing(save(key,data));
 }
 return {chat,restore,markInquiryShown,noteDifferentTurn,ownerTarget,previewTarget};
}
