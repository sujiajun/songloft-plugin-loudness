import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from '../node_modules/typescript/lib/typescript.js';
import * as sdk from '../node_modules/@songloft/plugin-sdk/dist/index.js';
import * as core from '../src/core.ts';
import * as tx from '../src/transaction.ts';
import * as reports from '../src/reports.ts';
import * as pathprobe from '../src/pathprobe.ts';

// Execute the actual main module with the real SDK router and an in-memory host.
// This checks lifecycle/API orchestration; real FFmpeg is covered by audio.test.mjs.
const source = fs.readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {compilerOptions:{target:ts.ScriptTarget.ES2020,module:ts.ModuleKind.CommonJS}}).outputText;
const logMeasurement = (i=-25,tp=-20) => JSON.stringify({input_i:String(i),input_tp:String(tp),input_lra:'2',input_thresh:'-35',target_offset:'0',normalization_type:'linear'});

async function host(options={}) {
  const files = new Map(), storage = new Map(), commands = [], scheduled = [], warnings = [];
  let clock=1000, harness;
  const put = (path,data,dir=false) => files.set(path,{data,size:dir?0:Buffer.byteLength(data),modTime:++clock,isDir:dir});
  put('music://','',true);
  for(const name of options.names || ['中文 空格.mp3']) put('music://'+name,'original audio '+name);
  for(const name of options.backups || []) put('music://'+name+'.sl-original','existing backup');
  for(const name of options.outputs || []) put('music://NEW/'+name,'existing output');
  if(options.lastJob) storage.set('lastJob',structuredClone(options.lastJob));
  const get = path => {const node=files.get(path);if(!node)throw new Error('not found: '+path);return node;};
  const apiFS = {
    async exists(path){return files.has(path);},
    async stat(path){const {size,modTime,isDir}=get(path);return {size,modTime,isDir};},
    async readFile(path){return get(path).data;},
    async writeFile(path,data){if(options.failReportWrite&&path.startsWith('reports/'))throw new Error('disk full');put(path,data);},
    async appendFile(path,data){if(options.failReportAppend&&path.startsWith('reports/'))throw new Error('disk full');const node=get(path);put(path,node.data+data);},
    async mkdir(){},
    async unlink(path){get(path);files.delete(path);},
    async rename(from,to){get(from);if(options.rename)await options.rename(from,to,harness);files.set(to,files.get(from));files.delete(from);},
    async readdir(path){
      const prefix=path.endsWith('/')?path:path+'/';
      return [...files.keys()].filter(x=>x.startsWith(prefix)&&x!==prefix&&!x.slice(prefix.length).includes('/')).map(x=>({name:x.slice(prefix.length),isDir:files.get(x).isDir}));
    },
  };
  const context=vm.createContext({
    exports:{},Uint8Array,console,
    require(name){
      if(name==='@songloft/plugin-sdk')return sdk;if(name==='./core.ts')return core;if(name==='./transaction.ts')return tx;if(name==='./reports.ts')return reports;if(name==='./pathprobe.ts')return pathprobe;
      if(name==='./lyrics-io.ts')return {
        async captureLyricsFromFile(_io,{input}){return {version:options.id3Version || 3,source:input,snapshot:{frames:[]}};},
        async restoreLyricsToFile(_io,{candidate,temp}){
          if(options.failLyrics)throw new Error('歌词帧校验失败');
          if(options.restoreNewCandidate){
            const restored={fsPath:temp.fsPath+'.lyrics-restored.tmp',diskPath:temp.diskPath+'.lyrics-restored.tmp'};
            put(restored.fsPath,'restored normalized audio');
            return restored;
          }
          return candidate;
        },
      };
      throw new Error(name);
    },
    setTimeout(fn){scheduled.push(fn);return scheduled.length;},setInterval(){return 1;},clearInterval(){},
    async fetch(url){
      const key=url.split('/').pop();
      return {ok:true,async json(){return {value:key==='music_path'?JSON.stringify({path:options.hostRoot || '/music'}):''};}};
    },
    songloft:{
      fs:apiFS,
      storage:{async get(key){return storage.get(key)||null;},async set(key,value){storage.set(key,JSON.parse(JSON.stringify(value)));}},
      plugin:{async getHostUrl(){return 'http://test.invalid';},async getToken(){return 'test-only';}},
      log:{warn(text){warnings.push(text);},error(text){warnings.push(text);}},
      command:{async exec(program,args){
        commands.push({program,args});
        const override=await options.exec?.(program,args,harness);
        if(override!==undefined)return override;
        let stdout='',stderr='';
        if(args.includes('-filters'))stdout='loudnorm';
        else if(args.includes('-encoders'))stdout='libmp3lame';
        else if(args.includes('format_tags=comment')){
          const disk=args.at(-1), mapped='music://'+disk.replace(/^\/app\/music\//,'');
          const marker=Buffer.from(files.get(mapped)?.data||'','base64').toString('latin1').match(/ICMT[\s\S]{4}([^\0]*)/)?.[1];
          stdout=JSON.stringify({format:{tags:{comment:options.badMapping?'wrong':marker}}});
        }else if(args.includes('-show_streams')){
          stdout=JSON.stringify({streams:[{codec_type:'audio',codec_name:'mp3',sample_rate:'44100',channels:2}],format:{duration:'10',tags:{title:'测试'}}});
        }else if(args.includes('loudnorm')||args.some(x=>x.startsWith('loudnorm='))){
          const output=args.at(-1), input=args[args.indexOf('-i')+1];
          if(!args.includes('libmp3lame'))stderr=logMeasurement(input.endsWith('.tmp')?-15:-25,input.endsWith('.tmp')?-10:-20);
          else {put('music://'+output.replace(/^\/app\/music\//,''),'normalized audio');stderr=logMeasurement();}
        }
        return {exitCode:0,stdout,stderr};
      }},
    },
  });
  vm.runInContext(compiled,context,{filename:'main.cjs'});
  const request=async(path,body,method=body===undefined?'GET':'POST',bytes=false)=>{
    const data=body===undefined?undefined:JSON.stringify(body);
    const result=await context.onHTTPRequest({method,path,headers:{},body:bytes&&data?new Uint8Array(Buffer.from(data)):data});
    return {status:result.statusCode,data:JSON.parse(result.body)};
  };
  harness={files,storage,commands,warnings,put,request,context,fs:apiFS,
    async start(mode='normalize',extra={}){return request('/api/start',{mode,confirm:'NORMALIZE -15 LUFS',config:{...core.defaults,rootPath:'/music'},...extra});},
    async finish(){
      for(const fn of scheduled.splice(0))fn();
      for(let n=0;n<100;n++){await new Promise(setImmediate);const status=await request('/api/status');if(!status.data.busy)return status.data.job;}
      throw new Error('job did not settle');
    },
  };
  await context.onInit();
  return harness;
}

test('normalize preserves original, verifies output, and exports segmented report',async()=>{
  const h=await host();const original=h.files.get('music://中文 空格.mp3').data;
  assert.equal((await h.start()).status,202);
  assert.equal((await h.request('/api/report')).status,409);
  const job=await h.finish();
  assert.equal(job.status,'completed');assert.equal(job.normalized,1);assert.equal(job.done,1);
  assert.equal(h.files.get('music://中文 空格.mp3').data,original);
  assert.equal(h.files.get('music://NEW/中文 空格.mp3').data,'normalized audio');
  assert.deepEqual(JSON.parse(h.files.get('pending-commit.json').data),{});
  assert(![...h.files.keys()].some(x=>x.includes('.sl-tmp-')||x.includes('.sl-check-')));
  const report=(await h.request('/api/report')).data;assert.equal(report.parts,1);
  const records=(await h.request(`/api/report/${job.id}/0`)).data.jsonl.trim().split('\n').map(JSON.parse);
  assert.equal(records[1].status,'normalized');
  assert.equal((await h.request('/api/report/other-abc123/0')).status,409);
  assert.equal((await h.request(`/api/report/${job.id}/-1`)).status,404);
});

test('analyze accepts UTF-8 byte body and leaves audio unchanged',async()=>{
  const h=await host();const original=h.files.get('music://中文 空格.mp3').data;
  const response=await h.request('/api/start',{mode:'analyze',config:{...core.defaults,rootPath:'/music'}},'POST',true);
  assert.equal(response.status,202);const job=await h.finish();
  assert.equal(job.results[0].status,'analyzed');assert.equal(job.normalized,0);
  assert.equal(h.files.get('music://中文 空格.mp3').data,original);
  assert(!h.files.has('music://中文 空格.mp3.sl-original'));
});

test('explicit confirmation is required before normalization',async()=>{
  const h=await host();assert.equal((await h.start('normalize',{confirm:''})).status,400);
  assert.equal((await h.request('/api/status')).data.busy,false);assert.equal(h.commands.length,0);
});

test('directory mapping mismatch stops before audio processing',async()=>{
  const h=await host({badMapping:true});await h.start();const job=await h.finish();
  assert.equal(job.status,'failed');assert.match(job.error,/路径映射不一致/);
  assert(!h.commands.some(x=>x.args.includes('-af')));assert(!h.files.has('music://中文 空格.mp3.sl-original'));
});

test('existing output avoids a second encoding',async()=>{
  const h=await host({outputs:['中文 空格.mp3']});await h.start();const job=await h.finish();
  assert.equal(job.skipped,1);assert.equal(h.files.get('music://NEW/中文 空格.mp3').data,'existing output');
  assert(!h.commands.some(x=>x.args.includes('libmp3lame')));
});

test('encoding error preserves source and removes uncommitted temp',async()=>{
  const h=await host({exec:async(_program,args,h)=>{
    if(args.includes('libmp3lame')){h.put('music://'+args.at(-1).replace(/^\/app\/music\//,''),'partial');return {exitCode:1,stdout:'',stderr:'encoder failed'};}
  }});await h.start();const job=await h.finish();
  assert.equal(job.status,'completed_with_errors');assert.equal(job.errors,1);
  assert(!h.files.has('music://中文 空格.mp3.sl-original'));assert(![...h.files.keys()].some(x=>x.includes('.sl-tmp-')));
});

test('bad output measurement prevents replacement',async()=>{
  const h=await host({exec:async(_program,args)=>{
    const input=args[args.indexOf('-i')+1];
    if(!args.includes('libmp3lame')&&input?.endsWith('.tmp'))return {exitCode:0,stdout:'',stderr:logMeasurement(-19,-8)};
  }});await h.start();const job=await h.finish();
  assert.equal(job.errors,1);assert.match(job.results[0].message,/输出响度/);
  assert(!h.files.has('music://中文 空格.mp3.sl-original'));assert(![...h.files.keys()].some(x=>x.includes('.sl-tmp-')));
});

test('cancel during encoding discards output and keeps source',async()=>{
  const h=await host({exec:async(_program,args,h)=>{if(args.includes('libmp3lame'))await h.request('/api/cancel',{});}});
  await h.start();const job=await h.finish();assert.equal(job.status,'cancelled');
  assert(!h.files.has('music://中文 空格.mp3.sl-original'));assert(![...h.files.keys()].some(x=>x.includes('.sl-tmp-')));
});

test('concurrent start and configuration writes are rejected while busy',async()=>{
  const h=await host();await h.start('analyze');
  assert.equal((await h.start('analyze')).status,409);
  assert.equal((await h.request('/api/config',core.defaults)).status,409);
  await h.finish();
});

test('report failure stops following files and persists the completed replacement',async()=>{
  const h=await host({names:['a.mp3','b.mp3'],failReportAppend:true});await h.start();const job=await h.finish();
  assert.equal(job.status,'failed');assert.equal(job.done,1);assert.equal(job.normalized,1);assert.match(job.error,/报告写入失败/);
  assert(h.files.has('music://NEW/a.mp3'));assert(!h.files.has('music://NEW/b.mp3'));
  assert.equal(h.storage.get('lastJob').results[0].status,'normalized');
});

test('lyrics restoration failure discards output and leaves source unchanged',async()=>{
  const h=await host({failLyrics:true});const original=h.files.get('music://中文 空格.mp3').data;
  await h.start();const job=await h.finish();
  assert.equal(job.errors,1);assert.match(job.results[0].message,/歌词帧校验失败/);
  assert.equal(h.files.get('music://中文 空格.mp3').data,original);
  assert(!h.files.has('music://NEW/中文 空格.mp3'));
  assert(![...h.files.keys()].some(x=>x.includes('.sl-tmp-')));
});

test('restored lyrics candidate is verified and published while the encoder temp is removed',async()=>{
  const moves=[];
  const h=await host({restoreNewCandidate:true,rename(from,to){if(to.startsWith('music://'))moves.push({from,to});}});
  const original=h.files.get('music://中文 空格.mp3').data;
  await h.start();const job=await h.finish();
  assert.equal(job.normalized,1);
  assert.equal(h.files.get('music://中文 空格.mp3').data,original);
  assert.equal(h.files.get('music://NEW/中文 空格.mp3').data,'restored normalized audio');
  assert.equal(moves.length,1);assert(moves[0].from.endsWith('.lyrics-restored.tmp'));
  assert.equal(moves[0].to,'music://NEW/中文 空格.mp3');
  assert(h.commands.some(({args})=>args.includes('-show_streams')&&args.at(-1).endsWith('.lyrics-restored.tmp')));
  assert(![...h.files.keys()].some(x=>x.includes('.sl-tmp-')));
});

test('failed validation of a restored candidate removes both temps and keeps the source',async()=>{
  const h=await host({restoreNewCandidate:true,exec:async(_program,args)=>{
    const input=args[args.indexOf('-i')+1];
    if(!args.includes('libmp3lame')&&input?.endsWith('.lyrics-restored.tmp'))
      return {exitCode:0,stdout:'',stderr:logMeasurement(-19,-8)};
  }});
  const original=h.files.get('music://中文 空格.mp3').data;
  await h.start();const job=await h.finish();
  assert.equal(job.errors,1);assert.match(job.results[0].message,/输出响度/);
  assert.equal(h.files.get('music://中文 空格.mp3').data,original);
  assert(!h.files.has('music://NEW/中文 空格.mp3'));
  assert(![...h.files.keys()].some(x=>x.includes('.sl-tmp-')));
});

test('cancel during restored candidate validation removes both temps and keeps the source',async()=>{
  const h=await host({restoreNewCandidate:true,exec:async(_program,args,h)=>{
    if(args.includes('-show_streams')&&args.at(-1).endsWith('.lyrics-restored.tmp'))await h.request('/api/cancel',{});
  }});
  const original=h.files.get('music://中文 空格.mp3').data;
  await h.start();const job=await h.finish();
  assert.equal(job.status,'cancelled');
  assert.equal(h.files.get('music://中文 空格.mp3').data,original);
  assert(!h.files.has('music://NEW/中文 空格.mp3'));
  assert(![...h.files.keys()].some(x=>x.includes('.sl-tmp-')));
});

test('source ID3 v2.4 is passed to the actual encoder invocation',async()=>{
  const h=await host({id3Version:4});await h.start();const job=await h.finish();
  assert.equal(job.normalized,1);
  const args=h.commands.find(x=>x.args.includes('libmp3lame')).args;
  assert.equal(args[args.indexOf('-id3v2_version')+1],'4');
});

test('recursive output creates the complete parent directory and excludes NEW on a second scan',async()=>{
  const h=await host({names:['专辑/子目录/歌.mp3']});
  h.put('music://专辑','',true);h.put('music://专辑/子目录','',true);
  const directories=[];h.fs.mkdir=async(path)=>{directories.push(path);h.put(path,'',true);};
  await h.start();const job=await h.finish();
  assert.equal(job.normalized,1);
  assert(directories.includes('music://NEW/专辑/子目录'));
  assert(h.files.has('music://NEW/专辑/子目录/歌.mp3'));
  // The simple mkdir mock does not synthesize ancestors: make NEW visible at
  // the scan root so the second run actually exercises output exclusion.
  h.put('music://NEW','',true);h.put('music://NEW/专辑','',true);
  await h.start('analyze');const again=await h.finish();
  assert.equal(again.total,1);
});

test('music root returned as relative music is exposed and resolved as /app/music',async()=>{
  const h=await host({hostRoot:'./relative-music'});
  h.context.songloft.songs={async localLibrary(options){assert.equal(options.include_tracks,false);return {root:'music'};}};
  const config=(await h.request('/api/config')).data;
  assert.equal(config.environment.musicRoot,'/app/music');
  const response=await h.start('analyze',{config:{...core.defaults,rootPath:''}});
  assert.equal(response.status,202);const job=await h.finish();
  assert.equal(job.status,'completed');assert.equal(job.config.rootPath,'/app/music');
});

test('restart marks an old running job interrupted without automatically starting it',async()=>{
  const h=await host({lastJob:{id:'old-abc123',status:'running',results:[]}});
  const status=(await h.request('/api/status')).data;assert.equal(status.busy,false);assert.equal(status.job.status,'interrupted');assert.equal(h.commands.length,0);
});
