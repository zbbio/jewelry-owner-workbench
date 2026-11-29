import {createHash} from 'node:crypto';
import {readFile,readdir,realpath} from 'node:fs/promises';
import path from 'node:path';
const sha=b=>createHash('sha256').update(b).digest('hex');
const leaf=s=>typeof s==='string'&&s.length>0&&!/[\\/\0]/u.test(s)&&s!=='.'&&s!=='..';
const welcome='把这批珠宝照片按实物分组，先不要建卡';
const entry='把今天这批珠宝照片按实物分组，先不要建卡';
export async function albumJoinPins({sourceRoot,appRoot,model,text}){
  const src=await realpath(sourceRoot);
  const entries=(await readdir(src,{withFileTypes:true})).filter(e=>/\.(?:jpe?g|png|webp)$/iu.test(e.name));
  if(!entries.length||entries.some(e=>!e.isFile()||!leaf(e.name)))throw Error('ALBUM_SHARED_SOURCE_UNAVAILABLE');
  const names=entries.map(e=>e.name).sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b)));
  const pairs=[];
  for(const n of names)pairs.push([n,sha(await readFile(path.join(src,n)))]);
  const sourcePin=sha(JSON.stringify(pairs));
  const rules=['agent.mjs','tools.mjs','album_publish.py','vision_classify.py','album-map.mjs','taxonomy.mjs','taxonomy.json'];
  const rulePins=await Promise.all(rules.map(async n=>[n,sha(await readFile(path.join(appRoot,n)))]));
  return {sourcePin,shareKey:sha(JSON.stringify([src,sourcePin,model||'deepseek-chat',rulePins,text===entry?welcome:text]))};
 }
