import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { captureLyricsFromFile, restoreLyricsToFile } from '../src/lyrics-io.ts';
import { MAX_ID3_TAG_BYTES, parseLyricsFrames, verifyLyrics } from '../src/lyrics.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ffmpeg = process.env.FFMPEG_PATH || path.resolve(root, '../test-tools/ffmpeg/ffmpeg-8.0.1-windows-x86_64/ffmpeg.exe');
const available = fs.existsSync(ffmpeg);
const cat = (...parts) => Buffer.concat(parts.map(x => Buffer.from(x)));
const be = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const ss = n => Buffer.from([(n >>> 21) & 127, (n >>> 14) & 127, (n >>> 7) & 127, n & 127]);
const text = value => cat([255, 254], Buffer.from(value, 'utf16le'));
const frame = (id, payload, version) => cat(Buffer.from(id), version === 4 ? ss(payload.length) : be(payload.length), [0, 0], payload);
function originalTag(version) {
  // Valid UTF-16 ID3 lyric frames: language + description + complete text/timestamps.
  const uslt = (language, description, lyrics) => frame('USLT', cat([1], Buffer.from(language), text(description), [0, 0], text(lyrics)), version);
  const sylt = frame('SYLT', cat([1], Buffer.from('zho'), [2, 1], text('逐字 中文'), [0, 0], text('第一句'), [0, 0], be(1250), text('第二句'), [0, 0], be(2500)), version);
  const body = cat(uslt('zho', '中文原词', '第一行\n第二行'), uslt('eng', 'alternative', 'line one\nline two'), sylt, Buffer.alloc(8));
  return cat(Buffer.from('ID3'), [version, 0, 0], ss(body.length), body);
}
function wav() {
  const samples = 8000, b = Buffer.alloc(44 + samples * 2);
  b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) b.writeInt16LE(Math.round(Math.sin(i * 2 * Math.PI * 440 / 16000) * 7000), 44 + i * 2);
  return b;
}
async function hash(file) {
  const digest = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}
function command(dir, program, args) {
  // Redirect handles to real files; never capture child stdout/stderr pipes.
  const log = path.join(dir, 'exec-' + Math.random().toString(16).slice(2));
  const stdout = fs.openSync(log + '.out', 'w'), stderr = fs.openSync(log + '.err', 'w');
  let result;
  const actualArgs = program === ffmpeg && process.platform === 'win32' ? args.map(arg => /^[A-Za-z]:\\/.test(arg) ? arg.replaceAll('\\', '/') : arg) : args;
  try { result = spawnSync(program, actualArgs, { stdio: ['ignore', stdout, stderr], windowsHide: true, shell: false }); }
  finally { fs.closeSync(stdout); fs.closeSync(stderr); }
  const out = fs.readFileSync(log + '.out', 'utf8'), err = fs.readFileSync(log + '.err', 'utf8');
  fs.unlinkSync(log + '.out'); fs.unlinkSync(log + '.err');
  if (result.error) throw result.error;
  return { exitCode: result.status ?? -1, stdout: out, stderr: err };
}
function success(dir, program, args) {
  const r = command(dir, program, args);
  assert.equal(r.exitCode, 0, r.stderr);
  return r;
}
function ffmpegToFile(dir, args, output) {
  // FFmpeg writes to an inherited regular-file handle, never a captured pipe.
  // This also avoids this installed build's direct-file output EACCES failure.
  const errPath = path.join(dir, 'ffmpeg-stderr-' + Math.random().toString(16).slice(2));
  const stdout = fs.openSync(output, 'wx'), stderr = fs.openSync(errPath, 'w');
  let result;
  try { result = spawnSync(ffmpeg, [...args, '-f', 'mp3', 'pipe:1'], { stdio: ['ignore', stdout, stderr], shell: false, windowsHide: true, timeout: 120000 }); }
  finally { fs.closeSync(stdout); fs.closeSync(stderr); }
  const error = fs.readFileSync(errPath, 'utf8'); fs.unlinkSync(errPath);
  assert.ifError(result.error); assert.equal(result.status, 0, error);
}
function bridge(dir, options = {}) {
  const reads = [], writes = [], commands = [];
  const disk = value => {
    assert.ok(value.startsWith('music://'), 'FS must receive bridge paths');
    return path.join(dir, value.slice('music://'.length));
  };
  const io = {
    platform: process.platform === 'win32' ? 'win32' : 'posix',
    fs: {
      async readFile(p, opts) { const file = disk(p), st = await fsp.stat(file); assert.ok(st.size <= MAX_ID3_TAG_BYTES, 'whole audio must never cross bridge'); reads.push({ path: p, bytes: st.size }); return (await fsp.readFile(file)).toString(opts?.encoding === 'base64' ? 'base64' : 'utf8'); },
      async writeFile(p, data, opts) { const b = Buffer.from(data, opts?.encoding === 'base64' ? 'base64' : 'utf8'); assert.ok(b.length <= MAX_ID3_TAG_BYTES); writes.push({ path: p, bytes: b.length }); await fsp.writeFile(disk(p), b); },
      async stat(p) { const s = await fsp.stat(disk(p)); return { size: s.size, modTime: s.mtimeMs, isDir: s.isDirectory() }; },
      async exists(p) { return fs.existsSync(disk(p)); },
      async unlink(p) { await fsp.unlink(disk(p)); },
    },
    async exec(program, args) { commands.push({ program, args }); const r = command(dir, program, args); options.afterExec?.(program, args, r); return r; },
    checkCancelled: options.checkCancelled,
  };
  return { io, reads, writes, commands, p: name => ({ fsPath: 'music://' + name, diskPath: path.join(dir, name) }) };
}
async function workspace(fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'songloft-lyrics-io-'));
  try { return await fn(dir); }
  finally { await fsp.rm(dir, { recursive: true, force: true }); }
}
function assertNoHelpers(dir) { assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes('.lyrics-')), []); }

for (const version of [3, 4]) test(`real FFmpeg MP3 >10MiB preserves ID3v2.${version} USLT/SYLT bytes, Chinese paths, audio tail and original hashes`, { skip: !available }, async t => {
  await workspace(async dir => {
    const { io, p, reads, writes, commands } = bridge(dir);
    const source = p(`原件 '${version}' 中文 音乐.mp3`), candidate = p(`编码 '${version}' 音乐.mp3`);
    const captureTemp = p('capture-' + version), restoreTemp = p('restore-' + version);
    fs.writeFileSync(path.join(dir, '音频 输入.wav'), wav());
    ffmpegToFile(dir, ['-v', 'error', '-nostdin', '-i', path.join(dir, '音频 输入.wav'), '-map_metadata', '-1', '-c:a', 'libmp3lame', '-id3v2_version', '0', '-write_xing', '0'], path.join(dir, 'bare.mp3'));
    const originalPrefix = originalTag(version);
    fs.writeFileSync(source.diskPath, cat(originalPrefix, fs.readFileSync(path.join(dir, 'bare.mp3'))));
    fs.truncateSync(source.diskPath, MAX_ID3_TAG_BYTES + 4096);
    const originalHash = await hash(source.diskPath);
    const captured = await captureLyricsFromFile(io, { input: source, temp: captureTemp });
    assert.equal(captured.version, version); assert.equal(captured.prefixBytes, originalPrefix.length);
    assert.equal(captured.snapshot.frames.length, 3);
    assert.deepEqual(captured.snapshot.frames.map(f => f.id), ['USLT', 'USLT', 'SYLT']);
    ffmpegToFile(dir, ['-v', 'error', '-nostdin', '-i', source.diskPath, '-map', '0:a:0', '-map_metadata', '-1', '-metadata', 'title=rendered title', '-c:a', 'libmp3lame', '-id3v2_version', String(version)], candidate.diskPath);
    fs.truncateSync(candidate.diskPath, MAX_ID3_TAG_BYTES + 8192);
    const candidateHash = await hash(candidate.diskPath), candidateData = fs.readFileSync(candidate.diskPath);
    const candidateTagSize = 10 + ((candidateData[6] << 21) | (candidateData[7] << 14) | (candidateData[8] << 7) | candidateData[9]);
    const restored = await restoreLyricsToFile(io, { original: captured, candidate, temp: restoreTemp });
    const outputData = fs.readFileSync(restored.diskPath);
    verifyLyrics(captured.snapshot, outputData);
    const outTagSize = 10 + ((outputData[6] << 21) | (outputData[7] << 14) | (outputData[8] << 7) | outputData[9]);
    assert.deepEqual(outputData.subarray(outTagSize), candidateData.subarray(candidateTagSize), 'audio and padding must be byte-identical');
    assert.equal(outputData[3], version);
    assert.equal(await hash(source.diskPath), originalHash, 'source must not change');
    assert.equal(await hash(candidate.diskPath), candidateHash, 'candidate must not change');
    assert.ok(reads.length && reads.every(r => r.bytes <= MAX_ID3_TAG_BYTES && r.bytes < 4096));
    assert.ok(writes.every(w => w.bytes < 4096));
    assert.ok(commands.every(c => c.program !== ffmpeg), 'byte I/O must not require trimmed FFmpeg data protocols');
    ffmpegToFile(dir, ['-v', 'error', '-nostdin', '-i', restored.diskPath, '-map', '0:a:0', '-c', 'copy'], path.join(dir, 'audio-check.mp3'));
    t.diagnostic(JSON.stringify({ version, sourceBytes: fs.statSync(source.diskPath).size, candidateBytes: candidateData.length, restoredBytes: outputData.length, sourceSHA256: originalHash, frames: captured.snapshot.frames.map(f => ({ id: f.id, bytes: f.bytes.length })), maximumBridgeRead: Math.max(...reads.map(r => r.bytes)) }));
    await fsp.unlink(restored.diskPath);
    assertNoHelpers(dir);
  });
});

test('unsafe | path is rejected before any read, execution, write or deletion', async () => workspace(async dir => {
  const { io, p, commands, reads, writes } = bridge(dir);
  const source = p('bad|path.mp3');
  await assert.rejects(captureLyricsFromFile(io, { input: source, temp: p('temp') }), /\|/);
  assert.equal(commands.length, 0); assert.equal(reads.length, 0); assert.equal(writes.length, 0);
}));

test('failed extraction and cancellation remove every derived helper and retain the original', async () => workspace(async dir => {
  const sourceName = 'source 中文.mp3'; fs.writeFileSync(path.join(dir, sourceName), cat(originalTag(3), Buffer.alloc(64)));
  const before = await hash(path.join(dir, sourceName));
  const failing = bridge(dir);
  failing.io.exec = async () => ({ exitCode: 7, stderr: 'injected external I/O failure' });
  await assert.rejects(captureLyricsFromFile(failing.io, { input: failing.p(sourceName), temp: failing.p('failed') }), /退出码 7/);
  assertNoHelpers(dir);
  let cancelled = false;
  const cancel = bridge(dir, { afterExec() { cancelled = true; }, checkCancelled() { if (cancelled) throw new Error('cancelled'); } });
  await assert.rejects(captureLyricsFromFile(cancel.io, { input: cancel.p(sourceName), temp: cancel.p('cancel') }), /cancelled/);
  assertNoHelpers(dir);
  assert.equal(await hash(path.join(dir, sourceName)), before);
}));

test('restoration cancellation after stream copy cleans output; incompatible ID3 versions never commit', async () => workspace(async dir => {
  const setup = bridge(dir), source = setup.p('source.mp3'), candidate = setup.p('candidate.mp3');
  fs.writeFileSync(source.diskPath, cat(originalTag(3), Buffer.alloc(100)));
  fs.writeFileSync(candidate.diskPath, cat(originalTag(3), Buffer.alloc(200)));
  const original = await captureLyricsFromFile(setup.io, { input: source, temp: setup.p('capture') });
  const sourceHash = await hash(source.diskPath), candidateHash = await hash(candidate.diskPath);
  let cancelled = false;
  const cancel = bridge(dir, { afterExec(_program, args) {
    const encoded = args[args.indexOf('-EncodedCommand') + 1];
    if (encoded && Buffer.from(encoded, 'base64').toString('utf16le').includes('.CopyTo(')) cancelled = true;
    if (args[0] === '-c') cancelled = true;
  }, checkCancelled() { if (cancelled) throw new Error('cancelled after copy'); } });
  await assert.rejects(restoreLyricsToFile(cancel.io, { original, candidate, temp: cancel.p('restore') }), /cancelled after copy/);
  assertNoHelpers(dir);
  assert.equal(await hash(source.diskPath), sourceHash); assert.equal(await hash(candidate.diskPath), candidateHash);
  fs.writeFileSync(candidate.diskPath, cat(originalTag(4), Buffer.alloc(200)));
  await assert.rejects(restoreLyricsToFile(setup.io, { original, candidate, temp: setup.p('mismatch') }), /版本不同/);
  assertNoHelpers(dir);
}));

test('pre-existing helpers are preserved and a no-lyrics source returns candidate without extra execution', async () => workspace(async dir => {
  const { io, p, commands } = bridge(dir), source = p('source.mp3'), candidate = p('candidate.mp3'), temp = p('occupied');
  fs.writeFileSync(source.diskPath, Buffer.alloc(64, 255));
  fs.writeFileSync(temp.diskPath + '.lyrics-header.tmp', 'do not delete');
  await assert.rejects(captureLyricsFromFile(io, { input: source, temp }), /已存在/);
  assert.equal(fs.readFileSync(temp.diskPath + '.lyrics-header.tmp', 'utf8'), 'do not delete');
  fs.unlinkSync(temp.diskPath + '.lyrics-header.tmp');
  const original = await captureLyricsFromFile(io, { input: source, temp: p('empty') });
  const count = commands.length;
  assert.equal(original.snapshot.frames.length, 0);
  assert.equal(await restoreLyricsToFile(io, { original, candidate, temp: p('unused') }), candidate);
  assert.equal(commands.length, count);
  assertNoHelpers(dir);
}));

test('specified same-source FFmpeg really lacks the proposed data extraction capabilities', { skip: !available }, async t => workspace(async dir => {
  const protocols = success(dir, ffmpeg, ['-hide_banner', '-protocols']).stdout;
  const demuxers = success(dir, ffmpeg, ['-hide_banner', '-demuxers']).stdout;
  const muxers = success(dir, ffmpeg, ['-hide_banner', '-muxers']).stdout;
  const missing = [!/^\s+subfile\s*$/m.test(protocols) && 'subfile protocol', !/^\s+concat\s*$/m.test(protocols) && 'concat protocol', !/^\s*D\s+data\s/m.test(demuxers) && 'data demuxer', !/^\s*E\s+data\s/m.test(muxers) && 'data muxer'].filter(Boolean);
  t.diagnostic('FFmpeg bounded-protocol unavailable: ' + missing.join(', '));
  const input = path.join(dir, '真实 中文 输入.mp3'); fs.writeFileSync(input, cat(originalTag(3), Buffer.alloc(64)));
  const before = await hash(input);
  const r = command(dir, ffmpeg, ['-v', 'error', '-nostdin', '-f', 'data', '-i', 'subfile,,start,0,end,10,,:file:' + input.replaceAll('\\', '/'), '-map', '0:0', '-c', 'copy', '-f', 'data', path.join(dir, 'bounded.bin')]);
  if (missing.length) { assert.notEqual(r.exitCode, 0); t.diagnostic(r.stderr.trim()); }
  assert.equal(await hash(input), before);
}));
