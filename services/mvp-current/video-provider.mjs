// Official Ark REST schemas reused from the already verified local experiment.
// API keys and expiring media URLs stay process-local. No dependency installation.
import fs from 'node:fs';import path from 'node:path';import {createHash,randomUUID} from 'node:crypto';
export const VIDEO_MODEL='doubao-seedance-2-5-260628';
const API='https://ark.cn-beijing.volces.com/api/v3';
const hash=b=>createHash('sha256').update(b).digest('hex');
const official=u=>{try{const x=new URL(u);return x.protocol==='https:'&&['.volces.com','.volcengine.com','.volccdn.com'].some(s=>x.hostname.endsWith(s));}catch{return false;}};
const error=(code,definitive=true)=>Object.assign(new Error(code),{code,definitive});
const expiredCode='ARK_REFERENCE_SIGNED_URL_EXPIRED';
function signedExpiry(value){
 const params=new URL(value).searchParams;
 const families=['X-Tos-','X-Amz-'].filter(p=>['Date','Expires','Signature'].some(k=>params.has(p+k)));
 if(families.length!==1)return null;
 const [date,life,signature]=['Date','Expires','Signature'].map(k=>params.getAll(families[0]+k));
 if(date.length!==1||life.length!==1||signature.length!==1||!signature[0]||!/^\d{1,10}$/u.test(life[0])||Number(life[0])<1)return null;
 const compact=/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/u;
 const iso=date[0].replace(compact,'$1-$2-$3T$4:$5:$6Z');
 if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u.test(iso))return null;
 const t=Date.parse(iso);
 if(!Number.isFinite(t)||new Date(t).toISOString().slice(0,19)!==iso.slice(0,19))return null;
 return t+Number(life[0])*1000;
}
const expired=(u,now)=>{const t=signedExpiry(u);return t!==null&&t<=now;};
function writeAtomic(p,j){if(!p)return;fs.mkdirSync(path.dirname(p),{recursive:true});const t=p+'.'+randomUUID()+'.tmp';fs.writeFileSync(t,JSON.stringify(j)+'\n',{mode:0o600});fs.renameSync(t,p);}
export function createArkVideoProvider({apiKey=process.env.ARK_API_KEY,enableRealSubmit=false,referenceFileId=null,assetStatePath=null,fetchImpl=globalThis.fetch,expectedReferenceSha256=process.env.MVP_VIDEO_REFERENCE_SHA256,expectedProductSha256={},refreshExpiredReference=false}={}){
 if(!expectedProductSha256||typeof expectedProductSha256!=='object'||Array.isArray(expectedProductSha256)||Object.entries(expectedProductSha256).some(([id,h])=>!(/^[A-Za-z0-9_-]{1,100}$/.test(id)&&/^[a-f0-9]{64}$/.test(h))))throw error('ARK_INVALID_PRODUCT_PINS');const productPins=Object.freeze({...expectedProductSha256});
 const signed=new Map();let createAttempts=0,fileUploads=0,getCalls=0;const productIds=Object.keys(productPins);
 function credential(){if(typeof apiKey!=='string'||!apiKey)throw error('ARK_KEY_NOT_CONFIGURED');}
 async function api(method,route,body,ambiguous=false){credential();let r;try{r=await fetchImpl(API+route,{method,headers:{Authorization:'Bearer '+apiKey,...(body&&!(body instanceof FormData)?{'Content-Type':'application/json'}:{})},body:body instanceof FormData?body:body?JSON.stringify(body):undefined,redirect:'error',signal:AbortSignal.timeout(100000)});}catch{throw error(ambiguous?'ARK_CREATE_OUTCOME_UNKNOWN':'ARK_TRANSPORT_ERROR',!ambiguous);}let j;try{j=await r.json();}catch{throw error('ARK_NON_JSON_RESPONSE',!ambiguous);}if(!r.ok)throw Object.assign(error('ARK_HTTP_'+r.status+'_'+String(j.error?.code||'ERROR').replace(/[^A-Za-z0-9_.-]/g,''),true),{requestId:r.headers.get('x-request-id')||r.headers.get('x-tt-logid')||null,httpStatus:r.status});return{data:j,date:r.headers.get('date'),requestId:r.headers.get('x-request-id')||r.headers.get('x-tt-logid')||null};}
 async function referenceURL(bytes){
  const digest=hash(bytes);let saved=null,offset=0,uploaded=false;
  try{if(assetStatePath)saved=JSON.parse(fs.readFileSync(assetStatePath,'utf8'));}catch{}
  const now=()=>Date.now()+offset;
  const clock=d=>{const at=Date.parse(d);if(Number.isFinite(at))offset=at-Date.now();};
  const result=r=>{if(refreshExpiredReference)clock(r.date);return r.data;};
  const lookup=async id=>{
   try{return result(await api('GET','/files/'+encodeURIComponent(id)));}
   catch(e){if(!/ARK_HTTP_(404|410)_/.test(e.code||''))throw e;return null;}
  };
  const cache=j=>writeAtomic(assetStatePath,{fileId:j.id,sha256:digest,expireAt:j.expire_at});
  const upload=async ()=>{
   uploaded=true;const f=new FormData();f.set('purpose','agent');f.set('expire_at',String(Math.floor(Date.now()/1000)+86400));
   f.set('file',new Blob([bytes],{type:'video/mp4'}),'reference_4s.mp4');fileUploads++;
   return result(await api('POST','/files',f));
  };
  const ready=async j=>{
   if(!j?.id)throw error('ARK_UPLOAD_NO_FILE_ID');
   for(let n=0;n<60&&(j.status==='processing'||!j.download_url);n++){
    j=result(await api('GET','/files/'+encodeURIComponent(j.id)));if(j.status==='failed')throw error('ARK_UPLOAD_PROCESSING_FAILED');
    if(j.status==='processing')await new Promise(r=>setTimeout(r,1000));
   }
   return j;
  };
  const download=async j=>{
   const u=j.download_url;if(!official(u))throw error('NONOFFICIAL_REFERENCE_MEDIA_URL');
   if(refreshExpiredReference&&expired(u,now()))throw error(expiredCode);
   let r;try{r=await fetchImpl(u,{redirect:'error',signal:AbortSignal.timeout(60000)});}catch{throw error('ARK_REFERENCE_DOWNLOAD_FAILED');}
   if(refreshExpiredReference)clock(r.headers.get('date'));
   if(!r.ok){
    if(refreshExpiredReference&&r.status===403&&expired(u,now()))throw error(expiredCode);
    throw error('ARK_REFERENCE_DOWNLOAD_HTTP_'+r.status);
   }
   const downloaded=Buffer.from(await r.arrayBuffer());
   if(hash(downloaded)!==digest)throw error('ARK_REFERENCE_REMOTE_HASH_MISMATCH');
   if(refreshExpiredReference&&expired(u,now()))throw error(expiredCode);
   return u;
  };
  const id=saved?.sha256===digest?saved.fileId:referenceFileId;
  let j=id?await lookup(id):null;
  if(!j||((!refreshExpiredReference||j.status!=='active')&&j.expire_at<=Math.floor(now()/1000)+1200)||j.status==='failed'){j=await upload();cache(j);}
  j=await ready(j);
  try{return await download(j);}
  catch(e){if(!refreshExpiredReference||e?.code!==expiredCode||uploaded)throw e;}
  const refreshed=await lookup(j.id);
  if(refreshed&&refreshed.status!=='failed'){
   const renewed=refreshed.status==='processing'?await ready(refreshed):refreshed;
   if(renewed.download_url){
    try{return await download(renewed);}
    catch(e){if(e?.code!==expiredCode)throw e;}
   }
  }
  j=await ready(await upload());
  const u=await download(j);cache(j);return u;
 }
 async function submit({productId,referencePath,productPath,prompt,requestKey,resolveReference}={}){
  if(!enableRealSubmit)throw error('ARK_VIDEO_POST_DISABLED');if(!productIds.includes(productId))throw error('ARK_PRODUCT_NOT_ENABLED');const ref=fs.readFileSync(referencePath),pic=fs.readFileSync(productPath);if(hash(ref)!==expectedReferenceSha256||hash(pic)!==productPins[productId])throw error('ARK_INPUT_HASH_MISMATCH');if(ref.length>200*1024*1024||pic.length>30*1024*1024)throw error('ARK_INPUT_TOO_LARGE');
  const url=await (resolveReference?resolveReference(ref,referenceURL):referenceURL(ref));const ext=path.extname(productPath).toLowerCase(),mime=({'.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.webp':'image/webp'})[ext];if(!mime)throw error('ARK_PRODUCT_MIME_REJECTED');
  const body={model:VIDEO_MODEL,content:[{type:'text',text:String(prompt||'编辑视频：按参考商品替换原珠串，保留原镜头及水印；AI合成草稿。')},{type:'video_url',video_url:{url},role:'reference_video'},{type:'image_url',image_url:{url:'data:'+mime+';base64,'+pic.toString('base64')},role:'reference_image'}],omni_reference_task_type:'edit',duration:-1,ratio:'adaptive',resolution:'480p',generate_audio:false,output_format:'mp4',watermark:true,seed:20261127};
  createAttempts++;const out=await api('POST','/contents/generations/tasks',body,true);if(typeof out.data.id!=='string'||!/^cgt-[A-Za-z0-9_-]+$/.test(out.data.id)&&!/^task-[A-Za-z0-9_-]+$/.test(out.data.id))throw error('ARK_CREATE_NO_TASK_ID',false);return{taskId:out.data.id,model:VIDEO_MODEL,requestId:out.requestId};
 }
 async function get(taskId){if(typeof taskId!=='string'||!/^[A-Za-z0-9_-]{1,100}$/.test(taskId))throw error('ARK_INVALID_TASK_ID');getCalls++;const j=(await api('GET','/contents/generations/tasks/'+encodeURIComponent(taskId))).data;if(j.id&&j.id!==taskId)throw error('ARK_TASK_ID_MISMATCH');if(j.model&&j.model!==VIDEO_MODEL)throw error('ARK_TASK_MODEL_MISMATCH');if(j.content?.video_url){if(!official(j.content.video_url))throw error('NONOFFICIAL_OUTPUT_MEDIA_URL');signed.set(taskId,j.content.video_url);}return{status:j.status,usage:j.usage||null,error:j.error?.code?{code:j.error.code}:null,model:j.model||VIDEO_MODEL,duration:j.duration,resolution:j.resolution};}
 async function download(taskId,destination){if(!signed.has(taskId))await get(taskId);const u=signed.get(taskId);if(!official(u))throw error('ARK_OUTPUT_NOT_READY');let r;try{r=await fetchImpl(u,{redirect:'error',signal:AbortSignal.timeout(120000)});}catch{throw error('ARK_OUTPUT_DOWNLOAD_FAILED');}if(!r.ok)throw error('ARK_OUTPUT_DOWNLOAD_HTTP_'+r.status);const bytes=Buffer.from(await r.arrayBuffer());if(bytes.length<12||bytes.subarray(4,8).toString()!=='ftyp')throw error('ARK_OUTPUT_NOT_MP4');fs.mkdirSync(path.dirname(destination),{recursive:true});fs.writeFileSync(destination,bytes,{flag:'wx',mode:0o600});signed.delete(taskId);return{bytes:bytes.length,sha256:hash(bytes)};}
 return{capabilities:{productIds,model:VIDEO_MODEL,mode:'edit',durationSeconds:4},submit,get,download,get audit(){return{createAttempts,fileUploads,getCalls,model:VIDEO_MODEL,secretOrSignedURLReturned:false};}};
}
