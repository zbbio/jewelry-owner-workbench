import {randomBytes,createHmac,createHash,scryptSync,timingSafeEqual} from 'node:crypto';
const html=value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const required=process.env.MVP_AUTH_REQUIRED==='1';
const password=process.env.MVP_ACCESS_PASSWORD||'';
if(required && password.length<16) throw new Error('MVP access password must be configured');
const salt=randomBytes(16);
const stored=required?scryptSync(password,salt,32):null;
const signingKey=process.env.MVP_SESSION_SECRET || randomBytes(32).toString('hex');
const sign=text=>createHmac('sha256',signingKey).update(text).digest('hex');
const secure=process.env.MVP_COOKIE_SECURE==='1';
const attempts=new Map();
const cleanNext=value=>value && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\')?value:'/';
export async function readBody(req,maxBytes=16384){
  const chunks=[];let size=0;for await(const c of req){size+=c.length;if(size>maxBytes){const e=new Error('body too large');e.statusCode=413;throw e;}chunks.push(c);}return Buffer.concat(chunks).toString('utf8');
}
export async function allowRequest(req,res){
  if(!required)return true;
  res.setHeader('cache-control','no-store');
  res.setHeader('x-content-type-options','nosniff');
  res.setHeader('referrer-policy','no-referrer');
  res.setHeader('x-frame-options','DENY');
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/health'){res.writeHead(200,{'content-type':'application/json'});res.end('{"status":"ok"}');return false;}
  const cookie=(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith('mvp_session='))?.slice(12);
  if(cookie){const [expires,nonce,signature]=cookie.split('.');const expected=sign(expires+'.'+nonce);if(Number(expires)>Date.now() && signature?.length===expected.length && timingSafeEqual(Buffer.from(signature),Buffer.from(expected)))return true;}
  if(url.pathname==='/login'){
    const next=cleanNext(url.searchParams.get('next'));
    if(req.method==='GET'){
      res.writeHead(200,{'content-type':'text/html; charset=utf-8'});res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>珠宝助手 · 演示登录</title><style>body{font:22px system-ui;background:#f6f7f2;color:#17352b;max-width:440px;padding:30px;margin:12vh auto}input,button{font:inherit;width:100%;padding:16px;margin:12px 0;box-sizing:border-box;border-radius:12px;border:1px solid #bacdc0}button{background:#175640;color:white}p{font-size:18px}</style><h1>珠宝店主助手</h1><p>内部演示，请输入访问密码</p><form method="post" action="/login?next=${html(encodeURIComponent(next))}"><label for="password">访问密码</label><input id="password" name="password" type="password" autocomplete="current-password" required><button>进入珠宝助手</button></form>`);return false;
    }
    if(req.method==='POST'){
      const addr=req.socket.remoteAddress;
      const now=Date.now();const recent=(attempts.get(addr)||[]).filter(t=>now-t<60000);attempts.set(addr,recent);
      if(recent.length>=8){res.writeHead(429,{'retry-after':'60'});res.end('请稍后再试');return false;}recent.push(now);
      const value=new URLSearchParams(await readBody(req)).get('password')||'';
      if(!timingSafeEqual(scryptSync(value,salt,32),stored)){res.writeHead(401,{'content-type':'text/plain; charset=utf-8'});res.end('密码不正确，请返回重试。');return false;}
      attempts.delete(addr);
      const token=Date.now()+12*3600000+'.'+randomBytes(20).toString('hex');
      res.writeHead(303,{'location':next,'set-cookie':`mvp_session=${token}.${sign(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200${secure?'; Secure':''}`});res.end();return false;
    }
  }
  if(req.method==='GET'){res.writeHead(303,{'location':'/login?next='+encodeURIComponent(cleanNext(req.url))});res.end();}
  else{res.writeHead(401,{'content-type':'application/json; charset=utf-8'});res.end('{"error":"请先登录演示"}');}
  return false;
}

// A separate proof for one existing conversation/task, never the general login cookie.
const ownerVideoEnabled=!required&&process.env.MVP_OWNER_VIDEO_ENTRY==='1';
function ownerVideoOptions(){
 if(!ownerVideoEnabled)return null;
 let origin;
 try{origin=new URL(process.env.MVP_OWNER_VIDEO_ORIGIN||'');}catch{throw Error('OWNER_VIDEO_ENTRY_CONFIG');}
 const port=Number(process.env.MVP_OWNER_VIDEO_HTTPS_PORT);
 const cert=process.env.MVP_OWNER_VIDEO_TLS_CERT, key=process.env.MVP_OWNER_VIDEO_TLS_KEY;
 if(origin.protocol!=='https:'||origin.href!==origin.origin+'/'||origin.username||origin.password||
    !Number.isSafeInteger(port)||port<1||port>65535||!cert||!key||
    (process.env.MVP_SESSION_SECRET||'').length<32||(process.env.MVP_OWNER_VIDEO_PASSWORD||'').length<24||process.env.MVP_OWNER_VIDEO_PASSWORD.length>256)
   throw Error('OWNER_VIDEO_ENTRY_CONFIG');
 return {origin:origin.origin,host:origin.host,port,cert,key};
}
export const ownerVideoTls=ownerVideoOptions();
const ownerVideoHash=ownerVideoTls?scryptSync(process.env.MVP_OWNER_VIDEO_PASSWORD,salt,32):null;
const leaseCookie='__Host-mvp_owner_video', browserCookie='__Host-mvp_owner_video_browser';
const secureAttributes='; Path=/; HttpOnly; Secure; SameSite=Strict';
const ttl=30*60*1000, ownerVideoAttempts=[];
const hex=/^[a-f0-9]{64}$/u;
const named=/^[a-f0-9]{32}$/u;
const digest=v=>createHash('sha256').update(v).digest('hex');
function singleCookie(req,name){
 const found=(req.headers.cookie||'').split(';').map(x=>x.trim()).filter(x=>x.startsWith(name+'='));
 return found.length===1?found[0].slice(name.length+1):null;
}
function trustedOwnerVideoTransport(req){
 const site=req.headers['sec-fetch-site'], origin=req.headers.origin;
 // The TLS socket, not a forwarded header, is the trust boundary.
 return ownerVideoTls&&req.socket.encrypted===true&&req.headers.host?.toLowerCase()===ownerVideoTls.host&&
   (!site||site==='same-origin'||site==='none')&&
   (req.method==='POST'?origin===ownerVideoTls.origin:!origin||origin===ownerVideoTls.origin);
}
const leaseSign=encoded=>sign('owner-video:v1:'+ownerVideoTls.origin+':'+encoded);
export function readOwnerVideoLease(req,browsers){
 if(!trustedOwnerVideoTransport(req))return null;
 const marker=singleCookie(req,browserCookie), proof=singleCookie(req,leaseCookie);
 if(!hex.test(marker||'')||!proof||!/^[A-Za-z0-9_-]{100,700}\.[a-f0-9]{64}$/u.test(proof))return null;
 const [encoded,mac]=proof.split('.');
 if(!timingSafeEqual(Buffer.from(mac,'hex'),Buffer.from(leaseSign(encoded),'hex')))return null;
 try{
  const p=JSON.parse(Buffer.from(encoded,'base64url'));
  return Number.isSafeInteger(p.expires)&&p.expires>Date.now()&&p.marker===digest(marker)&&
    browsers.includes(p.browser)&&named.test(p.conversation)&&hex.test(p.job)&&named.test(p.batch)&&hex.test(p.revision)?p:null;
 }catch{return null;}
}
export async function handleOwnerVideoEntry(req,res,url,findTarget){
 if(url.pathname!=='/owner-video/login')return false;
 // Keep the native form's same-origin Origin header without sending account URLs cross-origin.
 const headers={'cache-control':'private, no-store','referrer-policy':'same-origin','x-content-type-options':'nosniff',
  'content-security-policy':"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"};
 const note=(status,text)=>{res.writeHead(status,{...headers,'content-type':'text/plain; charset=utf-8'});res.end(text);return true;};
 if(!trustedOwnerVideoTransport(req))return note(404,'店主视频入口不可用。');
 const conversation=url.searchParams.get('conversation'),job=url.searchParams.get('job');
 if([...url.searchParams].length!==2||!named.test(conversation||'')||!hex.test(job||''))return note(404,'原会话或任务不可用。');
 const target=findTarget(conversation,job);
 if(!target)return note(404,'原会话或任务不可用。请使用保存原会话的浏览器。');
 if(req.method==='GET'){
  if(!hex.test(singleCookie(req,browserCookie)||''))res.setHeader('set-cookie',browserCookie+'='+randomBytes(32).toString('hex')+secureAttributes);
  res.writeHead(200,{...headers,'content-type':'text/html; charset=utf-8'});
  res.end('<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>店主视频授权</title><h1>店主视频授权</h1><p>只验证这次商品卡任务的店主身份。登录不会制片，也不会修改商品卡。</p><form method="post" action="/owner-video/login?conversation='+conversation+'&amp;job='+job+'"><label for="owner-password">店主视频口令</label><input type="password" id="owner-password" name="password" autocomplete="current-password" required maxlength="256"><button type="submit">验证后返回原对话</button></form></html>');
  return true;
 }
 if(req.method!=='POST')return note(405,'此入口只接受查看或提交验证。');
 const marker=singleCookie(req,browserCookie);
 if(!hex.test(marker||'')||!/^application\/x-www-form-urlencoded(?:;|$)/iu.test(req.headers['content-type']||''))
  return note(403,'请从受保护的原入口验证。');
 const now=Date.now();
 while(ownerVideoAttempts.length&&ownerVideoAttempts[0]<=now-60000)ownerVideoAttempts.shift();
 if(ownerVideoAttempts.length>=8){res.setHeader('retry-after','60');return note(429,'请稍后再试。');}
 ownerVideoAttempts.push(now);
 const fields=new URLSearchParams(await readBody(req,2048)),value=fields.get('password');
 if([...fields].length!==1||!value||value.length>256||!timingSafeEqual(scryptSync(value,salt,32),ownerVideoHash))
  return note(401,'店主验证失败。');
 const current=findTarget(conversation,job);
 if(!current||current.batch!==target.batch||current.revision!==target.revision||current.browser!==target.browser)
  return note(409,'原任务已变化，请回到原对话。');
 const encoded=Buffer.from(JSON.stringify({...current,conversation,job,marker:digest(marker),expires:Date.now()+ttl})).toString('base64url');
 res.writeHead(303,{...headers,location:'/?conversation='+conversation,
  'set-cookie':leaseCookie+'='+encoded+'.'+leaseSign(encoded)+secureAttributes+'; Max-Age='+ttl/1000});
 res.end();return true;
}
