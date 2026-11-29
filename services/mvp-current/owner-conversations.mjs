import {createHash} from 'node:crypto';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

// The previous renderer skips passive media markers, so a source rollback needs no data cleanup.
const welcomeStorageKind='media';
const welcome={id:'welcome',kind:'welcome',text:'Hi，你好呀，我是你的助手小珠。需要我帮你整理相册里的照片吗？',data:null};
const hash=s=>createHash('sha256').update(s,'utf8').digest('hex');
export const conversationId=s=>typeof s==='string'&&/^[a-f0-9]{32}$/u.test(s);
export function openOwnerConversations(dir){
 const db=new DatabaseSync(path.join(dir,'owner-conversations.sqlite'));
 db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000");
 db.exec(`
  CREATE TABLE IF NOT EXISTS owner_conversations(
   id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, updated INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS owner_conversations_recent ON owner_conversations(owner,updated DESC);
  CREATE TABLE IF NOT EXISTS owner_conversation_turns(
   seq INTEGER PRIMARY KEY, conversation TEXT NOT NULL REFERENCES owner_conversations(id),
   key TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, payload TEXT,
   UNIQUE(conversation,key)
  );
 `);
 const lookup=db.prepare('SELECT owner FROM owner_conversations WHERE id=?');
 const start=db.prepare('INSERT OR IGNORE INTO owner_conversations(id,owner,title,updated) VALUES(?,?,?,?)');
 const touch=db.prepare('UPDATE owner_conversations SET updated=? WHERE id=? AND owner=?');
 const add=db.prepare('INSERT OR IGNORE INTO owner_conversation_turns(conversation,key,kind,text,payload) VALUES(?,?,?,?,?)');
 const update=db.prepare('UPDATE owner_conversation_turns SET payload=? WHERE conversation=? AND key=? AND kind=?');
 const recent=db.prepare('SELECT id,title FROM owner_conversations WHERE owner=? ORDER BY updated DESC,rowid DESC LIMIT 32');
 const replay=db.prepare('SELECT key AS id,kind,text,payload FROM owner_conversation_turns WHERE conversation=? ORDER BY seq');
 const catalogAnchor=db.prepare("SELECT key,kind FROM owner_conversation_turns WHERE conversation=? AND kind IN ('album','catalog') ORDER BY seq DESC LIMIT 1");
 const findChat=db.prepare("SELECT payload FROM owner_conversation_turns WHERE conversation=? AND key=? AND kind='chat'");
 const own=ctx=>!!ctx&&lookup.get(ctx.id)?.owner===ctx.owner;
 function latestCatalog(ctx){
  const row=own(ctx)&&catalogAnchor.get(ctx.id);
  return row?.kind==='catalog'?row.key:null;
 }
 function chatPayload(ctx,id){
  const row=own(ctx)&&findChat.get(ctx.id,id);
  return row?.payload?JSON.parse(row.payload):null;
 }
 const newest=db.prepare('SELECT key,kind,payload FROM owner_conversation_turns WHERE conversation=? ORDER BY seq DESC LIMIT 1');
 const contextRows=db.prepare('SELECT key,kind,text,payload FROM owner_conversation_turns WHERE conversation=? ORDER BY seq DESC LIMIT 10');
 const plain=s=>typeof s==='string'?s.replace(/<[^>]*>/gu,'').slice(0,800):'';
 function context(ctx){
  if(!own(ctx))return {items:[],last:null};
  const rows=contextRows.all(ctx.id).reverse();
  const items=[];
  let last=null;
  for(const row of rows){
   const data=row.payload?JSON.parse(row.payload):null;
   const greeting=row.kind===welcomeStorageKind&&row.key===welcome.id;
   const turnReply=plain(greeting?welcome.text:data?.reply);
   const prompt=plain(data?.albumFollowupShown?.text);
   if(!greeting&&plain(row.text))items.push({role:'user',content:plain(row.text)});
   if(turnReply)items.push({role:'assistant',content:turnReply});
   if(prompt&&row.kind!=='chat')items.push({role:'assistant',content:prompt});
   else if(prompt&&prompt!==turnReply)items.push({role:'assistant',content:prompt});
   last={id:row.key,kind:greeting?'welcome':row.kind,text:row.text,data,reply:turnReply};
  }
  return {items,last};
 }
 function presentWelcome(ctx){
  if(!ctx)return false;
  put(ctx,welcomeStorageKind,welcome.id,welcome.text,{presentedAt:Date.now()},false,true);
  return context(ctx).last?.kind==='welcome';
 }
 const isLatestTurn=(ctx,key)=>own(ctx)&&newest.get(ctx.id)?.key===key;
 const contains=db.prepare("SELECT 1 FROM owner_conversation_turns WHERE conversation=? AND key=? AND kind='album'");
 function followup(ctx,source){
  if(!ctx||lookup.get(ctx.id)?.owner!==ctx.owner)return null;
  const row=newest.get(ctx.id),data=row?.payload?JSON.parse(row.payload):{};
  if(!row||data.albumFollowupClosed)return null;
  if(row.kind==='album'&&(!source||row.key===source))return {row,data,skipped:false};
  if(row.kind==='chat'&&data.albumFollowupSkip&&(!source||data.albumFollowupSkip===source)&&contains.get(ctx.id,data.albumFollowupSkip))return {row,data,skipped:true};
  return null;
 }
 function shownFollowup(ctx,source){
  if(!hasAlbum(ctx,source))return null;
  for(const row of replay.all(ctx.id)){
   const shown=row.payload&&JSON.parse(row.payload).albumFollowupShown;
   if(shown?.sourceAlbumJobId===source)return shown;
  }
  return null;
 }
 function rememberFollowup(ctx,shown){
  const saved=shownFollowup(ctx,shown.sourceAlbumJobId);
  if(saved)return saved;
  const active=followup(ctx,shown.sourceAlbumJobId);
  if(!active)return null;
  return update.run(JSON.stringify({...active.data,albumFollowupShown:shown}),ctx.id,active.row.key,active.row.kind)
   .changes===1?shown:null;
 }
 function closeFollowup(ctx){
  const active=followup(ctx);
  if(active)update.run(JSON.stringify({...active.data,albumFollowupClosed:true}),ctx.id,active.row.key,active.row.kind);
 }
 function hasAlbum(ctx,id){return !!ctx&&lookup.get(ctx.id)?.owner===ctx.owner&&!!contains.get(ctx.id,id);}
 function select(owner,id){
  if(!owner||!conversationId(id))return null;
  const old=lookup.get(id);
  if(old&&old.owner!==owner)return null;
  return {owner,id,scope:hash('mvp-owner-conversation-v1:'+owner+':'+id)};
 }
 function put(ctx,kind,id,text,payload=null,welcomeShown=false,firstOnly=false){
  if(!ctx)return;
  db.exec('BEGIN IMMEDIATE');
  try{
   const now=Date.now(), title=Array.from(text.trim()).slice(0,32).join('')||(kind==='photo'?'照片消息':'新对话');
   const first=start.run(ctx.id,ctx.owner,title,now).changes===1;
   if(lookup.get(ctx.id)?.owner!==ctx.owner)throw Error('conversation ownership changed');
   if(first&&welcomeShown)add.run(ctx.id,welcome.id,welcomeStorageKind,welcome.text,null);
   if((first||!firstOnly)&&add.run(ctx.id,id,kind,text,payload?JSON.stringify(payload):null).changes)touch.run(now,ctx.id,ctx.owner);
   db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
 }
 function settle(ctx,id,payload,kind='chat'){
  if(own(ctx))update.run(JSON.stringify(payload),ctx.id,id,kind);
 }
 return {select,put,settle,context,presentWelcome,latestCatalog,chatPayload,isLatestTurn,followup,closeFollowup,hasAlbum,shownFollowup,rememberFollowup,close:()=>db.close(),read(owner,ctx){
  const turns=ctx?replay.all(ctx.id).map(({payload,...row})=>row.id===welcome.id&&row.kind===welcomeStorageKind?
    welcome:{...row,data:payload?JSON.parse(payload):null}):[];
  if(!turns.some(t=>t.kind==='welcome')&&turns.some(t=>t.kind==='album'&&t.data?.fromWelcome===true))turns.unshift(welcome);
  return {recent:recent.all(owner),turns};
 }};
}
