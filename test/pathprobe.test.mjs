import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {waveProbe} from '../src/pathprobe.ts';

test('directory probe is a valid RIFF WAV with a unique INFO comment',()=>{
  const token='abc123def456ghi789';
  const wav=Buffer.from(waveProbe(token),'base64');
  assert.equal(wav.toString('ascii',0,4),'RIFF');assert.equal(wav.readUInt32LE(4),wav.length-8);
  assert.equal(wav.toString('ascii',8,12),'WAVE');assert(wav.includes(Buffer.from(token+'\0')));
  assert.throws(()=>waveProbe('../../bad'));
});

const bundled=fileURLToPath(new URL('../../test-tools/ffmpeg/ffmpeg-8.0.1-windows-x86_64/ffprobe.exe',import.meta.url));
const executable=process.env.SONGLOFT_TEST_FFPROBE || (fs.existsSync(bundled)?bundled:null);
test('trimmed real FFprobe reads the directory mapping token from WAV',{skip:!executable},()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'songloft-pathprobe-'));
  try{
    const input=path.join(directory,'中文 目录.wav'),stdout=path.join(directory,'stdout.json'),stderr=path.join(directory,'stderr.txt');
    const token='abc123def456ghi789';fs.writeFileSync(input,Buffer.from(waveProbe(token),'base64'));
    const out=fs.openSync(stdout,'w'),err=fs.openSync(stderr,'w');
    let result;
    try{result=spawnSync(executable,['-v','error','-show_entries','format_tags=comment','-of','json',input],{stdio:['ignore',out,err],timeout:10000,windowsHide:true});}
    finally{fs.closeSync(out);fs.closeSync(err);}
    if(result.error)throw result.error;
    assert.equal(result.status,0,fs.readFileSync(stderr,'utf8'));
    assert.equal(JSON.parse(fs.readFileSync(stdout,'utf8')).format.tags.comment,token);
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
});
