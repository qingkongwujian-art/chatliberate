import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const source=path.join(root,'apps/backup-extension');
const dest=process.env.CHATLIBERATE_EXTENSION_DIR || 'D:/ChatGPT-Backups/setup/edge-extension';
fs.mkdirSync(dest,{recursive:true});
const manifestFile=path.join(source,'manifest.json');
const manifest=JSON.parse(fs.readFileSync(manifestFile,'utf8'));
if(!manifest.key){
  const {publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  manifest.key=publicKey.export({type:'spki',format:'der'}).toString('base64');
  fs.writeFileSync(manifestFile,JSON.stringify(manifest,null,2));
}
const extensionId=[...createHash('sha256').update(Buffer.from(manifest.key,'base64')).digest().subarray(0,16)].map(b=>String.fromCharCode(97+(b>>4),97+(b&15))).join('');
for(const name of ['manifest.json','options.html','options.css','options.js'])fs.copyFileSync(path.join(source,name),path.join(dest,name));
await esbuild.build({entryPoints:[path.join(source,'content.js')],bundle:true,outfile:path.join(dest,'content.js'),format:'iife',platform:'browser',target:'chrome120'});
await esbuild.build({entryPoints:[path.join(source,'background.js')],bundle:true,outfile:path.join(dest,'background.js'),format:'esm',platform:'browser',target:'chrome120'});
fs.writeFileSync(path.join(dest,'build-info.json'),JSON.stringify({extensionId,source:root,builtAt:new Date().toISOString()},null,2));
console.log(JSON.stringify({extensionId,extensionDirectory:dest}));
