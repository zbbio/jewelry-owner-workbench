import path from "node:path";
import {readFileSync,writeFileSync,renameSync,lstatSync,mkdirSync,rmdirSync,unlinkSync} from "node:fs";
import {createHash,randomUUID} from "node:crypto";
import {isAlbumBatch,viewAlbumRow} from "./album-map.mjs";
import {buildAlbumFacets} from "./album-facets.mjs";
import {demoBase,albumV2Base} from "./paths.mjs";
const sha=b=>createHash("sha256").update(b).digest("hex");
const readJSON=p=>JSON.parse(readFileSync(p,"utf8"));
const bindingPath=path.join(albumV2Base,"已核单图货号.json");
const active=path.join(albumV2Base,"商品分类展示.json");
const manifestPath=path.join(albumV2Base,"分类结果.json");
const indexPath=path.join(demoBase,"商品卡索引.json");
const lock=path.join(albumV2Base,".album-publish.lock");
export function albumPublicationLocked(){
 try{lstatSync(lock);return true;}
 catch(e){return e.code!=="ENOENT";}
}
let review=null;
export function useCatalogAlbumReview(service){review=service;}
const fileVersion=p=>{try{return sha(readFileSync(p));}catch(e){if(e.code==="ENOENT")return null;throw e;}};
export function currentCatalogAlbum({includeSource=false}={}){
 try{
  const bytes=readFileSync(manifestPath),m=JSON.parse(bytes);
  const revision=sha(JSON.stringify([sha(bytes),fileVersion(bindingPath),fileVersion(indexPath),review?.revision(m.batchId)??null]));
  return isAlbumBatch(m?.batchId)&&m.classificationMode==="deepseek_vision"&&
    Array.isArray(m.items)&&m.items.length>0&&m.fileCount===m.items.length?
    {batchId:m.batchId,fileCount:m.fileCount,classificationMode:m.classificationMode,revision,
     ...(includeSource?{sourceRoot:typeof m.sourceRoot==='string'&&path.isAbsolute(m.sourceRoot)&&!/[\x00-\x1f]/u.test(m.sourceRoot)?path.normalize(m.sourceRoot):null}:{})}:null;
 }catch{return null;}
}
const matches=(album,pin)=>!!album&&!!pin&&album.batchId===pin.batchId&&album.fileCount===pin.total&&(!pin.revision||album.revision===pin.revision);
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function snapshot(withFacts=false){
 const manifest=readJSON(manifestPath);
 const bindings=readJSON(bindingPath);
 const indexBytes=readFileSync(indexPath);
 if(bindings.indexSha256!==sha(indexBytes))throw Error("FACTS_INDEX_PIN_MISMATCH");
 if(!isAlbumBatch(manifest?.batchId)||!Array.isArray(manifest.items)||!Array.isArray(bindings.items)||
    !bindings.items.length||manifest.items.length!==manifest.fileCount||manifest.fileCount!==bindings.items.length)
   throw Error("NO_COMPLETE_LIVE_ALBUM");
 const byFile=new Map(manifest.items.map(row=>[row.file,row]));
 const cards=JSON.parse(indexBytes.toString("utf8")).cards;
 if(byFile.size!==bindings.items.length||!Array.isArray(cards))throw Error("ALBUM_SET_MISMATCH");
 const cardIds=new Map();
 for(const card of cards)cardIds.set(card.cardId,(cardIds.get(card.cardId)||0)+1);
 const effective=review?.project(manifest,buildAlbumFacets(manifest.items,bindings,{cards},sha(indexBytes)));
 if(review&&!effective)throw Error("ALBUM_REVIEW_INVALID");
 const byEffective=new Map(effective?.map(row=>[row.item.file,row]));
 const rows=Object.create(null), seen=new Set(), videoSources=[];
 for(const pin of bindings.items){
  const row=byFile.get(pin.file);
  if(!row||seen.has(pin.file)||row.sha256!==pin.sha256||!/^[a-f0-9]{64}$/u.test(pin.sha256??"")||
      typeof pin.cardId!=="string"||cardIds.get(pin.cardId)!==1)
    throw Error("ALBUM_FACTS_BINDING_MISMATCH");
  seen.add(pin.file);
  if(withFacts)videoSources.push({sku:pin.cardId,file:row.file,group:row.group,sha256:row.sha256});
  const corrected=byEffective.get(row.file), view=corrected?.view??viewAlbumRow(row,manifest);
  const material=corrected?.corrections.material;
  const fields={classification:view.classification,category:view.category,subtype:view.subtype,...(material?{material}:{})};
  const existing=rows[pin.cardId];
  if(existing){
   // Multiple photos can count as one existing card only when their effective facts agree.
   const comparable=x=>[x.classification.status,x.classification.categoryId,x.classification.subtypeId,x.category,x.subtype,x.material??null];
   if(!equal(comparable(existing),comparable(fields)))throw Error("ALBUM_CARD_FACTS_CONFLICT");
   existing.classification={...existing.classification,evidenceRefs:[...new Set([...existing.classification.evidenceRefs,...fields.classification.evidenceRefs])]};
  }else rows[pin.cardId]={...fields,imageSha256:row.sha256};
 }
 const projection={batchId:manifest.batchId,taxonomyVersion:manifest.taxonomyVersion,rows};
 return withFacts?{projection,cards,videoSources}:projection;
}
// Read-back verifies the full published rows, not only a copied status or row count.
export function readCatalogProjection(pin){
 try{
  if(!matches(currentCatalogAlbum(),pin))return null;
  const expected=snapshot(), saved=readJSON(active);
  return expected.batchId===pin.batchId&&Object.keys(expected.rows).length>0&&equal(saved,expected)&&matches(currentCatalogAlbum(),pin)
    ?{batchId:pin.batchId,total:Object.keys(expected.rows).length}:null;
 }catch{return null;}
}
export const catalogFactVersion=card=>sha(JSON.stringify(card));
export function readCatalogFactCards(){
 const cards=readJSON(indexPath).cards;
 if(!Array.isArray(cards))throw Error('CATALOG_FACTS_UNAVAILABLE');
 return cards;
}
function verifiedCatalogSnapshot(pin){
 if(!matches(currentCatalogAlbum(),pin))return null;
 const {projection,cards,videoSources}=snapshot(true), published=readJSON(active);
 if(projection.batchId!==pin.batchId||Object.keys(projection.rows).length===0||
    !equal(projection,published)||!matches(currentCatalogAlbum(),pin))return null;
 if(!Array.isArray(cards))throw Error("CATALOG_CONFIRMATION_FACTS_MISSING");
 return {projection,cards,videoSources};
}
export function readCatalogVideoSources(pin){
 try{
  const verified=verifiedCatalogSnapshot(pin);
  if(!verified)return null;
  const names=new Map(verified.cards.map(c=>[c.cardId,c.name]));
  return verified.videoSources.map(x=>({...x,name:names.get(x.sku)}));
 }catch{return null;}
}
export function readBoundCatalogFactCards(pin){
 const verified=verifiedCatalogSnapshot(pin);
 if(!verified)return null;
 return verified.cards.filter(c=>Object.hasOwn(verified.projection.rows,c.cardId));
}
// Only the current, independently re-read publication may produce a scoped job snapshot.
export function readCatalogConfirmation(pin){
 const verified=verifiedCatalogSnapshot(pin);
 if(!verified)return null;
 const {projection,cards}=verified;
 const itemsBySku=new Map();
 for(const card of cards){
  const sku=card?.cardId;
  if(typeof sku!=="string"||!Object.hasOwn(projection.rows,sku))continue;
  if(itemsBySku.has(sku))throw Error("CATALOG_CONFIRMATION_AMBIGUOUS_SKU");
  const items=new Map();
  const pending=(name,value)=>typeof value==="string"&&new RegExp("^(?:"+name+")?(?:待核实|未核实|待确认)$","u").test(value.trim());
  const hasPrice=value=>typeof value==="number"?Number.isFinite(value)&&value>=0:
   typeof value==="string"&&/^(?:[¥￥]\s*)?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?(?:\s*元)?$/u.test(value.trim());
  if(pending("尺寸",card.size))items.set("size","尺寸待核实");
  if(pending("证书",card.certificate))items.set("certificate","证书待核实");
  if(!hasPrice(card.price))items.set("price","价格待核实");
  const c=projection.rows[sku].classification;
  // Do not turn legacy model text or a malformed label (no evidence) into a task.
  if(c?.status==="needs_review"&&c.evidenceRefs?.length)items.set("classification","品类或类型待核实");
  itemsBySku.set(sku,{sku,factVersion:catalogFactVersion(card),name:typeof card.name==="string"&&card.name.trim()?card.name.slice(0,180):sku,
   items:[...items].map(([field,label])=>({field,label}))});
 }
 if(itemsBySku.size!==Object.keys(projection.rows).length)return null;
 const products=[...itemsBySku.values()].filter(p=>p.items.length);
 return {productCount:products.length,itemCount:products.reduce((sum,p)=>sum+p.items.length,0),products};
}
export function applyPhotoClassifications(expected){
 const unavailable={total:0,status:"requires_album",classificationSource:"none"};
 let owns=false,pending=null;
 try {
  // Share the album publisher's filesystem writer reservation (also covers external publishers).
  mkdirSync(lock);owns=true;
  const source=currentCatalogAlbum();
  const pin=expected??(source&&{batchId:source.batchId,total:source.fileCount});
  if(!matches(source,pin))return unavailable;
  let snap;
  try{snap=snapshot();}catch{return {...unavailable,status:"unmapped"};}
  const total=Object.keys(snap.rows).length;
  if(snap.batchId!==pin.batchId||!total||!matches(currentCatalogAlbum(),pin))return unavailable;
  let saved;try{saved=readJSON(active);}catch{}
  if(!equal(saved,snap)){
   const stage=path.join(albumV2Base,"projection-"+randomUUID()+".tmp");
   writeFileSync(stage,JSON.stringify(snap,null,2)+"\n",{flag:"wx",encoding:"utf8"});pending=stage;
   if(!matches(currentCatalogAlbum(),pin)||!equal(snapshot(),snap))return unavailable;
   renameSync(pending,active);pending=null;
  }
  if(!readCatalogProjection(pin))return unavailable;
  return {total,batchId:snap.batchId,taxonomyVersion:snap.taxonomyVersion,
    classificationMode:"deepseek_vision",classificationSource:"album_snapshot",visionCalls:0};
 } catch {
  return unavailable;
 } finally{
  if(pending)try{unlinkSync(pending);}catch{}
  if(owns)try{rmdirSync(lock);}catch{}
 }
}
export function projectLegacyCards(cards) {
 try {
  const p=readJSON(active), verified=snapshot();
  if(JSON.stringify(p)!==JSON.stringify(verified))return cards;
  const applied=cards.filter(c=>Object.hasOwn(p.rows,c.cardId)).map(card=>{
   const x=p.rows[card.cardId];
   return {...card,classification:x.classification,category:x.category,type:x.subtype,...(x.material?{material:x.material,materialSource:"店主确认"}:{}),classificationBatchId:p.batchId};
  });
  return [...applied,...cards.filter(c=>!Object.hasOwn(p.rows,c.cardId))];
 } catch {return cards;}
}
