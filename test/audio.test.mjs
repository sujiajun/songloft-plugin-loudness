import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, openSync, closeSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { deflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import {
  configure, analysisArgs, renderArgs, measurement, probeInfo, verify, canLinear,
} from '../src/core.ts';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tools = resolve(project, '../test-tools/ffmpeg/ffmpeg-8.0.1-windows-x86_64');
const ffmpeg = process.env.SONGLOFT_TEST_FFMPEG || join(tools, 'ffmpeg.exe');
const ffprobe = process.env.SONGLOFT_TEST_FFPROBE || join(tools, 'ffprobe.exe');
const keep = process.env.SONGLOFT_TEST_KEEP === '1';
const missingDefaultTools = !process.env.SONGLOFT_TEST_FFMPEG && !process.env.SONGLOFT_TEST_FFPROBE &&
  (!existsSync(ffmpeg) || !existsSync(ffprobe));
function audioTest(name, fn) {
  test(name, { skip: missingDefaultTools ? 'Set SONGLOFT_TEST_FFMPEG and SONGLOFT_TEST_FFPROBE to run real audio tests' : false }, fn);
}
let invocation = 0;

// Windows confinement disallows captured child-process pipes. Direct the child
// to regular files and only read them after it exits; no shell is involved.
function command(directory, executable, args, { allowFailure = false } = {}) {
  const id = String(++invocation).padStart(3, '0');
  const stdoutPath = join(directory, `${id}.stdout.txt`);
  const stderrPath = join(directory, `${id}.stderr.txt`);
  const stdout = openSync(stdoutPath, 'w');
  const stderr = openSync(stderrPath, 'w');
  let result;
  try {
    result = spawnSync(executable, args, {
      stdio: ['ignore', stdout, stderr], timeout: 120_000, windowsHide: true,
    });
  } finally {
    closeSync(stdout); closeSync(stderr);
  }
  const output = { stdout: readFileSync(stdoutPath, 'utf8'), stderr: readFileSync(stderrPath, 'utf8'), stdoutPath, status: result.status };
  assert.ifError(result.error);
  if (!allowFailure) assert.equal(result.status, 0,
    `${executable} ${args.map(x => JSON.stringify(x)).join(' ')}\n${output.stderr.slice(-8000)}`);
  return output;
}
function workspace(t) {
  assert.ok(existsSync(ffmpeg), `FFmpeg missing: ${ffmpeg}; set SONGLOFT_TEST_FFMPEG`);
  assert.ok(existsSync(ffprobe), `FFprobe missing: ${ffprobe}; set SONGLOFT_TEST_FFPROBE`);
  const directory = mkdtempSync(join(tmpdir(), 'songloft-loudness-audio-'));
  t.after(() => {
    if (keep) { t.diagnostic(`Temporary test files retained at ${directory}`); return; }
    // This exact absolute path was created above. Never remove a supplied path.
    assert.equal(dirname(directory), resolve(tmpdir()));
    assert.ok(directory.startsWith(join(tmpdir(), 'songloft-loudness-audio-')));
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}
function probe(directory, input) {
  return JSON.parse(command(directory, ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', input]).stdout);
}
function analyze(directory, input, config) {
  return measurement(command(directory, ffmpeg, analysisArgs(input, config)).stderr);
}
function wave(directory, rate, channels, sample, seconds = 12) {
  const samples = rate * seconds;
  const dataSize = samples * channels * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0); buffer.writeUInt32LE(36 + dataSize, 4); buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(rate, 24); buffer.writeUInt32LE(rate * channels * 2, 28);
  buffer.writeUInt16LE(channels * 2, 32); buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36); buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i++) for (let channel = 0; channel < channels; channel++) {
    const value = sample(i / rate, channel);
    assert.ok(value >= -1 && value <= 1, 'Synthetic fixture must not clip');
    buffer.writeInt16LE(Math.round(value * 32767), 44 + (i * channels + channel) * 2);
  }
  const path = join(directory, '合成 输入.wav');
  writeFileSync(path, buffer);
  return path;
}
function source(directory, input, rate, channels, amplitude, extra = [], sample, seconds = 12) {
  const wav = wave(directory, rate, channels, sample || ((time, channel) => amplitude * (
    Math.sin(2 * Math.PI * (channel === 0 ? 440 : 659) * time) +
    0.16 * Math.sin(2 * Math.PI * (channel === 0 ? 1300 : 1800) * time))), seconds);
  command(directory, ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-n', '-i', wav,
    ...extra, '-c:a', 'libmp3lame', '-b:a', rate < 32000 ? '160k' : '320k',
    '-ar', String(rate), '-ac', String(channels), '-id3v2_version', '3', input]);
}
function normalize(t, directory, input, config = configure({})) {
  const output = join(directory, '输出 已统一.mp3');
  const inputHash = createHash('sha256').update(readFileSync(input)).digest('hex');
  const beforeProbe = probe(directory, input);
  const before = analyze(directory, input, config);
  const info = probeInfo(JSON.stringify(beforeProbe));
  const rendered = command(directory, ffmpeg, renderArgs(input, output, config, before, info));
  const pass = measurement(rendered.stderr);
  const afterProbe = probe(directory, output);
  const after = analyze(directory, output, config);
  const outInfo = probeInfo(JSON.stringify(afterProbe));
  verify(info, outInfo, after, config);
  if (!config.allowDynamic) assert.equal(pass.type, 'linear', 'Dynamic-disabled runs must actually remain linear');
  assert.equal(createHash('sha256').update(readFileSync(input)).digest('hex'), inputHash, 'Original test MP3 changed');
  assert.ok(Math.abs(after.i - config.targetLufs) <= 0.5);
  assert.ok(after.tp <= Math.min(0, config.truePeak + 0.5));
  assert.equal(outInfo.sampleRate, info.sampleRate);
  assert.equal(outInfo.channels, info.channels);
  assert.equal(outInfo.coverCount, info.coverCount);
  assert.ok(Math.abs(outInfo.duration - info.duration) <= Math.max(0.3, info.duration * 0.001));
  t.diagnostic(JSON.stringify({
    name: input.substring(directory.length + 1), sampleRate: info.sampleRate,
    channels: info.channels, encoding: config.encoding, before: { i: before.i, tp: before.tp, lra: before.lra },
    after: { i: after.i, tp: after.tp, lra: after.lra }, method: pass.type,
    durationDifference: Number((outInfo.duration - info.duration).toFixed(6)),
  }));
  return { output, info, outInfo, before, after, pass, beforeProbe, afterProbe };
}

for (const rate of [22050, 44100, 48000]) {
  for (const channels of [1, 2]) {
    const low = channels === 1;
    audioTest(`real MP3 ${rate} Hz ${channels} channel: ${low ? 'low' : 'high'} loudness, Chinese spaced path`, t => {
      const directory = workspace(t);
      const input = join(directory, `中文 音乐 ${rate} ${channels}.mp3`);
      source(directory, input, rate, channels, low ? 0.025 : 0.65);
      const result = normalize(t, directory, input, configure({
        allowDynamic: false, encoding: rate === 48000 && channels === 2 ? 'v0' : '320k',
      }));
      assert.ok(low ? result.before.i < -25 : result.before.i > -10);
      assert.equal(canLinear(result.before, configure({})), true);
      assert.equal(result.pass.type, 'linear');
    });
  }
}

audioTest('real silent MP3 is rejected before rendering', t => {
  const directory = workspace(t);
  const input = join(directory, '静音 测试.mp3');
  const wav = wave(directory, 44100, 1, () => 0, 6);
  command(directory, ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-n',
    '-i', wav, '-c:a', 'libmp3lame', '-b:a', '320k', input]);
  assert.equal(probeInfo(JSON.stringify(probe(directory, input))).channels, 1);
  assert.throws(() => analyze(directory, input, configure({})), /静音|无法测量|超出/);
  assert.equal(existsSync(join(directory, '输出 已统一.mp3')), false);
});

audioTest('real varying-level MP3 has nonzero LRA and stays linear when dynamic mode is disabled', t => {
  const directory = workspace(t);
  const input = join(directory, '动态范围 非零.mp3');
  source(directory, input, 44100, 2, 0, [], (time, channel) => {
    const envelope = time < 10 ? 0.035 : time < 20 ? 0.065 : 0.035;
    return envelope * Math.sin(2 * Math.PI * (channel === 0 ? 440 : 659) * time);
  }, 30);
  const result = normalize(t, directory, input, configure({ allowDynamic: false }));
  assert.ok(result.before.lra > 1, `Expected real LRA > 1 LU, got ${result.before.lra}`);
  assert.equal(canLinear(result.before, configure({})), true);
  assert.equal(result.pass.type, 'linear');
  assert.ok(Math.abs(result.after.lra - result.before.lra) < 0.3, 'Linear gain should preserve LRA');
});

audioTest('real transient-rich MP3 requires peak limiting and passes independent dynamic verification', t => {
  const directory = workspace(t);
  const input = join(directory, '瞬态 峰值受限.mp3');
  source(directory, input, 48000, 2, 0, [], (time, channel) => {
    const phase = time % 2;
    const pulse = phase < 0.006 ? 0.7 * Math.sin(Math.PI * phase / 0.006) : 0;
    return 0.028 * Math.sin(2 * Math.PI * (channel === 0 ? 440 : 659) * time) + pulse;
  }, 18);
  const before = analyze(directory, input, configure({ allowDynamic: false }));
  assert.equal(canLinear(before, configure({ allowDynamic: false })), false);
  assert.equal(existsSync(join(directory, '输出 已统一.mp3')), false);
  const result = normalize(t, directory, input);
  assert.equal(result.pass.type, 'dynamic');
  assert.equal(canLinear(result.before, configure({})), false);
});

function png(directory) {
  const crc32 = data => {
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const header = Buffer.alloc(8); header.writeUInt32BE(data.length); header.write(type, 4);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])));
    return Buffer.concat([header, data, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 2;
  const pixels = Buffer.from([0, 245, 70, 40, 40, 150, 220, 0, 40, 150, 220, 245, 70, 40]);
  const file = join(directory, '小型 合成封面.png');
  writeFileSync(file, Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]));
  return file;
}
function cover(directory, input) {
  const result = command(directory, ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-i', input,
    '-map', '0:v:0', '-c:v', 'copy', '-f', 'image2pipe', '-']);
  return readFileSync(result.stdoutPath);
}

audioTest('real text tags survive while ReplayGain/R128/iTunNORM/MP3GAIN tags are removed', t => {
  const directory = workspace(t);
  const input = join(directory, '标签 清理增益.mp3');
  const tags = {
    title: '中文 标题', artist: '歌手 Artist', album: '测试 专辑', genre: 'Test 测试',
    track: '3/12', disc: '1/2', date: '2026', composer: '作曲 测试',
    comment: '常规备注 comment', lyrics: '第一行 中文歌词\n第二行 Lyrics', songloft_custom: '自定义 标签',
  };
  const gainTags = {
    replaygain_track_gain: '-6.00 dB', replaygain_track_peak: '0.9',
    replaygain_album_gain: '-5.00 dB', replaygain_album_peak: '0.95',
    R128_TRACK_GAIN: '-1024', R128_ALBUM_GAIN: '-512',
    iTunNORM: '00001234 00005678', MP3GAIN_UNDO: '+003,+003,N', MP3GAIN_MINMAX: '111,222',
  };
  const extra = [];
  for (const [key, value] of Object.entries({ ...tags, ...gainTags })) extra.push('-metadata', key + '=' + value);
  source(directory, input, 44100, 2, 0.035, extra);
  const result = normalize(t, directory, input);
  const normalizeTags = values => Object.fromEntries(Object.entries(values).map(([key, value]) => [key.toLowerCase(), value]));
  const beforeTags = normalizeTags(result.beforeProbe.format.tags);
  const afterTags = normalizeTags(result.afterProbe.format.tags);
  for (const [key, value] of Object.entries(tags)) {
    assert.equal(beforeTags[key], value, `Source tag not created: ${key}`);
    assert.equal(afterTags[key], value, `Output tag changed: ${key}`);
  }
  assert.equal(result.info.tags.length, Object.keys(gainTags).length);
  assert.deepEqual(result.outInfo.tags, []);
  for (const key of Object.keys(afterTags)) assert.doesNotMatch(key, /^(replaygain_|r128_|mp3gain|itunnorm$)/i);
  assert.equal(result.info.coverCount, 0);
  t.diagnostic(`Preserved ${Object.keys(tags).length} text tags; removed ${result.info.tags.length} gain tags`);
  const outputHash = createHash('sha256').update(readFileSync(result.output)).digest('hex');
  const collision = command(directory, ffmpeg,
    renderArgs(input, result.output, configure({}), result.before, result.info), { allowFailure: true });
  assert.match(collision.stderr, /already exists|Not overwriting/i);
  assert.equal(createHash('sha256').update(readFileSync(result.output)).digest('hex'), outputHash,
    'Existing output must not be overwritten');
});

for (const targetLufs of [-23, -9]) {
  audioTest(`real MP3 honors the entered ${targetLufs} LUFS target`, t => {
    const directory = workspace(t);
    const input = join(directory, `自定义目标 ${targetLufs}.mp3`);
    source(directory, input, 44100, 2, 0.035);
    const result = normalize(t, directory, input, configure({ targetLufs, allowDynamic: false }));
    assert.ok(Math.abs(result.after.i - targetLufs) <= 0.5);
  });
}

for (const kind of ['png', 'jpeg']) {
  audioTest(`real ${kind.toUpperCase()} cover is copied unchanged or safely refused when the tool cannot read dimensions`, t => {
    const directory = workspace(t);
    const input = join(directory, `${kind} 封面.mp3`);
    let picture = png(directory);
    if (kind === 'jpeg') {
      // A 2x2 solid-color JPEG, synthesized with Pillow. No real artwork and no
      // image library is needed when the test runs (this build omits PNG decode).
      picture = join(directory, '小型 合成封面.jpg');
      writeFileSync(picture, Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCvRRRX9IH8uH//2Q==', 'base64'));
    }
    source(directory, input, 44100, 2, 0.035, ['-f', 'image2', '-video_size', '2x2', '-i', picture,
      '-map', '0:a:0', '-map', '1:v:0', '-c:v', 'copy', '-disposition:v:0', 'attached_pic',
      '-metadata', 'title=中文 封面音乐', '-metadata:s:v:0', 'title=中文 封面',
      '-metadata:s:v:0', 'comment=Cover (front)']);
    const inputHash = createHash('sha256').update(readFileSync(input)).digest('hex');
    const probed = probe(directory, input);
    const info = probeInfo(JSON.stringify(probed));
    assert.equal(info.coverCount, 1);
    const video = probed.streams.find(stream => stream.codec_type === 'video');
    if (!(video.width > 0 && video.height > 0)) {
      const output = join(directory, '不支持封面的 试编码.tmp');
      const before = analyze(directory, input, configure({}));
      const failed = command(directory, ffmpeg,
        renderArgs(input, output, configure({}), before, info), { allowFailure: true });
      assert.notEqual(failed.status, 0);
      assert.match(failed.stderr, /dimensions not set/);
      assert.equal(createHash('sha256').update(readFileSync(input)).digest('hex'), inputHash);
      t.diagnostic(`${kind.toUpperCase()} attached picture: tool reports no dimensions; rendering refused with dimensions not set; original SHA-256 unchanged`);
      return;
    }
    const result = normalize(t, directory, input);
    const sourceCover = cover(directory, input), outputCover = cover(directory, result.output);
    assert.deepEqual(sourceCover, readFileSync(picture));
    assert.deepEqual(outputCover, sourceCover);
    const afterVideo = result.afterProbe.streams.find(stream => stream.codec_type === 'video');
    assert.equal(afterVideo.codec_name, video.codec_name);
    assert.deepEqual(afterVideo.tags, video.tags);
    assert.equal(result.afterProbe.format.tags.title, '中文 封面音乐');
    t.diagnostic(`${kind.toUpperCase()} cover bytes preserved; SHA-256 ${createHash('sha256').update(outputCover).digest('hex')}`);
  });
}
