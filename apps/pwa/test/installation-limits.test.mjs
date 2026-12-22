import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {validatePwaBundlePayload,buildPwaBundle} from '../scripts/build-bundle.mjs';
import {MAX_CONTENT_ENTRIES,MAX_OBJECT_BYTES,MAX_EXECUTABLE_MODULES,MAX_INSTALLATION_BYTES} from '../src/installation-limits.mjs';
const fixture=()=>({formatVersion:1,gameEntryText:'{}',launchManifestText:'{}',presentation: { formatVersion: 1, scripts: [], styles: [] },executables:[{logicalModule:'demo.mjs',mime:'text/javascript',source:'export default 1;',contentVersion:'sha256:test'}],content:[]});
const rows=n=>Array.from({length:n},(_,i)=>({databasePath:'Demo',kind:'record',namespace:'struct.demo',key:'k'+i,mime:'application/json',encoding:'base64',body:'e30='}));
test('installer content limit accepts 5076 and exact boundary; rejects boundary plus one',()=>{
 const p=fixture();for(const n of [5076,MAX_CONTENT_ENTRIES]){p.content=rows(n);assert.doesNotThrow(()=>validatePwaBundlePayload(p));}p.content=rows(MAX_CONTENT_ENTRIES+1);assert.throws(()=>validatePwaBundlePayload(p),/Content entry limit/);
});
test('executable count, UTF-8 object bytes and aggregate installation bytes remain bounded',()=>{
 const p=fixture(),e=p.executables[0];p.executables=Array.from({length:MAX_EXECUTABLE_MODULES+1},(_,i)=>({...e,logicalModule:'m'+i}));assert.throws(()=>validatePwaBundlePayload(p),/executable entry limit/);
 p.executables=[{...e,source:'😀'.repeat(MAX_OBJECT_BYTES/4+1)}];assert.throws(()=>validatePwaBundlePayload(p),/object exceeds/);
 const source='x'.repeat(MAX_OBJECT_BYTES);
 const overhead=Buffer.byteLength(p.gameEntryText)+Buffer.byteLength(p.launchManifestText);
 p.executables=Array.from({length:MAX_INSTALLATION_BYTES/MAX_OBJECT_BYTES},(_,i)=>({...e,logicalModule:'m'+i,source:i ? source : source.slice(overhead)}));
 assert.doesNotThrow(()=>validatePwaBundlePayload(p));
 p.executables[0].source+='x';
 assert.throws(()=>validatePwaBundlePayload(p),/installation exceeds/);
});
test('over-limit publication rejects before replacing an existing staging directory',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'lr-install-limit-'));try{const p=fixture();p.content=rows(MAX_CONTENT_ENTRIES+1);await writeFile(join(dir,'payload.json'),JSON.stringify(p));await writeFile(join(dir,'sentinel'),'preserve');await assert.rejects(buildPwaBundle({bundlePath:join(dir,'payload.json'),outputDir:dir,appId:'limit-test',basePath:'/test/'}),/Content entry limit/);assert.equal(await readFile(join(dir,'sentinel'),'utf8'),'preserve');}finally{await rm(dir,{recursive:true,force:true});}
});
