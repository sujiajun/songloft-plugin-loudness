import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  TARGET, defaults, configure, relative, absolute, program, fsPath, diskPath,
  join, safeName, measurement, canLinear, alreadyGood, filter, analysisArgs,
  probeInfo, renderArgs, verify, outputRelative, outputDirectoryRelative,
} from '../src/core.ts';

const config = () => configure({});
const measured = (changes = {}) => ({ i: -25, tp: -15, lra: 5, threshold: -35, offset: 0, ...changes });
const audio = (changes = {}) => ({ sampleRate: 44100, channels: 2, duration: 120, coverCount: 1, tags: [], ...changes });
const loudnorm = (changes = {}) => JSON.stringify({
  input_i: '-25.10', input_tp: '-15.20', input_lra: '4.50', input_thresh: '-35.40',
  output_i: '-15.00', output_tp: '-5.10', output_lra: '4.50', output_thresh: '-25.30',
  normalization_type: 'linear', target_offset: '0.10', ...changes,
}, null, 2);
const probe = (changes = {}) => ({ streams: [
  { codec_type: 'audio', codec_name: 'mp3', sample_rate: '44100', channels: 2, duration: '12' },
  { codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } },
], format: { duration: '12.03', tags: { title: '中文 标题', REPLAYGAIN_TRACK_GAIN: '-4 dB', iTunNORM: 'old' } }, ...changes });

test('configure supplies isolated defaults, strips unknown keys, and accepts Chinese spaced paths', () => {
  const first = config();
  assert.deepEqual(first, defaults);
  first.truePeak = -5;
  assert.equal(config().truePeak, -2);
  const c = configure({ source: 'external', rootPath: ' D:\\音乐 库\\ ', directory: '专辑 名\\第一辑/',
    ffmpegPath: 'D:/Tools 音频/ffmpeg.exe', encoding: 'v0', unknown: 'ignored' });
  assert.equal(c.rootPath, 'D:/音乐 库');
  assert.equal(c.directory, '专辑 名/第一辑');
  assert.equal(c.ffmpegPath, 'D:\\Tools 音频\\ffmpeg.exe');
  assert.equal(c.encoding, 'v0');
  assert.equal('unknown' in c, false);
  assert.equal(fsPath(c, '专辑 名/歌曲 一.mp3'), 'D:/音乐 库/专辑 名/歌曲 一.mp3');
  assert.equal(diskPath(c, '专辑 名/歌曲 一.mp3'), 'D:/音乐 库/专辑 名/歌曲 一.mp3');
  assert.equal(fsPath(config(), '歌曲 一.mp3'), 'music://歌曲 一.mp3');
});

test('configure rejects invalid boundaries and types rather than coercing them', () => {
  const invalid = [
    { source: 'other' }, { source: 'external' }, { encoding: '128k' },
    { recursive: 'true' }, { allowDynamic: 1 }, { truePeak: '-2' },
    { truePeak: NaN }, { truePeak: Infinity }, { truePeak: -9.01 }, { truePeak: -0.99 },
    { timeoutSeconds: 29 }, { timeoutSeconds: 301 }, { timeoutSeconds: 30.5 },
    { maxFiles: 0 }, { maxFiles: 20001 }, { maxFiles: 1.5 },
  ];
  for (const value of invalid) assert.throws(() => configure(value), JSON.stringify(value));
  assert.equal(configure({ truePeak: -9, timeoutSeconds: 30, maxFiles: 1 }).truePeak, -9);
  assert.equal(configure({ truePeak: -1, timeoutSeconds: 300, maxFiles: 20000 }).truePeak, -1);
});

test('target loudness accepts the complete native loudnorm range and rejects unsupported values', () => {
  for (const targetLufs of [-50, -25.5, -5]) assert.equal(configure({ targetLufs }).targetLufs, targetLufs);
  for (const targetLufs of [-50.01, -4.99, 0, 1, NaN, Infinity, -Infinity, '-15', null])
    assert.throws(() => configure({ targetLufs }), /-50 至 -5 LUFS/);
});

test('relative paths and file names reject traversal and rooted paths', () => {
  assert.equal(relative('专辑\\磁盘一//歌曲'), '专辑/磁盘一/歌曲');
  assert.equal(relative(''), '');
  for (const path of ['/', '\\', '/music', 'C:\\Music', '../Music', 'a/../b', './b', 'a/./b', 'a\u0000b'])
    assert.throws(() => relative(path), path);
  assert.equal(safeName('中文 歌曲.mp3'), true);
  for (const name of ['', '.', '..', 'a/evil.mp3', 'a\\evil.mp3', 'a\u0000.mp3']) assert.equal(safeName(name), false, name);
});

test('absolute roots remain absolute when normalized and joined', () => {
  assert.equal(absolute('/'), '/');
  assert.equal(absolute('D:\\'), 'D:/');
  assert.equal(absolute('D:/'), 'D:/');
  assert.equal(absolute('/music//中文 目录/'), '/music/中文 目录');
  assert.equal(join('/', '歌曲.mp3'), '/歌曲.mp3');
  assert.equal(diskPath(configure({ rootPath: 'D:/' }), '歌曲.mp3'), 'D:/歌曲.mp3');
  assert.equal(diskPath(configure({ rootPath: '/' }), '歌曲.mp3'), '/歌曲.mp3');
  for (const path of ['', 'music', 'D:Music', '//server/share', '/a/../b', '/a/./b', '/a\u0000b']) assert.throws(() => absolute(path), path);
});

test('output directories stay relative at the music root and preserve selected subdirectory structure', () => {
  const root = configure({});
  assert.equal(outputDirectoryRelative(root), 'NEW');
  assert.equal(outputRelative(root, '专辑/歌.mp3'), 'NEW/专辑/歌.mp3');
  const selected = configure({ directory: '音乐/华语', outputDirectory: '导出/NEW' });
  assert.equal(outputDirectoryRelative(selected), '音乐/华语/导出/NEW');
  assert.equal(outputRelative(selected, '音乐/华语/专辑/歌.mp3'), '音乐/华语/导出/NEW/专辑/歌.mp3');
});

test('program retains local executable spelling and rejects remote or control input', () => {
  assert.equal(program(' ffmpeg '), 'ffmpeg');
  assert.equal(program('/bin/ffmpeg'), '/bin/ffmpeg');
  assert.equal(program('D:/Tools 音频/ffmpeg.exe'), 'D:\\Tools 音频\\ffmpeg.exe');
  assert.equal(program(''), '');
  for (const path of ['https://example/ffmpeg', '../ffmpeg', 'ff\u0000mpeg']) assert.throws(() => program(path));
});

test('loudnorm measurement parses noise around the final JSON and numeric values', () => {
  assert.deepEqual(measurement(`banner\n{unrelated}\n${loudnorm()}\nfinished`),
    { i: -25.1, tp: -15.2, lra: 4.5, threshold: -35.4, offset: 0.1, type: 'linear' });
  assert.equal(measurement(loudnorm({ input_i: -20 })).i, -20);
  assert.equal(measurement(loudnorm() + loudnorm({ input_i: '-19' })).i, -19);
});

test('loudnorm rejects silence, missing values, null, blank, and nonnumeric fields', () => {
  const invalid = [
    { input_i: '-inf', input_tp: '-inf', target_offset: 'inf' },
    { input_i: null }, { input_tp: '' }, { input_lra: ' ' }, { input_thresh: null },
    { target_offset: false }, { input_i: '-100' }, { input_tp: '21' }, { input_lra: '-1' },
    { input_lra: '101' }, { input_i: '1' }, { target_offset: 'NaN' },
  ];
  for (const value of invalid) assert.throws(() => measurement(loudnorm(value)), JSON.stringify(value));
  assert.throws(() => measurement(loudnorm({ input_thresh: undefined })));
  assert.throws(() => measurement('FFmpeg error with no JSON'));
  assert.throws(() => measurement('{"input_i": malformed}'));
});

test('loudnorm does not reuse an earlier result if the final result is silence', () => {
  assert.throws(() => measurement(loudnorm() + '\n' + loudnorm({ input_i: '-inf', input_tp: '-inf' })));
});

test('linear eligibility and already-good boundaries keep peak headroom', () => {
  const c = config();
  assert.equal(canLinear(measured({ tp: -12 }), c), true);
  assert.equal(canLinear(measured({ tp: -11.99 }), c), false);
  assert.equal(canLinear(measured({ lra: 50 }), c), true);
  assert.equal(canLinear(measured({ lra: 50.01 }), c), false);
  assert.equal(alreadyGood(measured({ i: TARGET, tp: -1.5 }), c), true);
  assert.equal(alreadyGood(measured({ i: -15.31, tp: -3 }), c), false);
  assert.equal(alreadyGood(measured({ i: -15, tp: -1.49 }), c), false);
});

test('filter and analysis map one audio stream, preserve safe argv, and supply measured pass parameters', () => {
  const c = config(), m = measured();
  assert.equal(filter(c), 'loudnorm=I=-15:TP=-2:LRA=50:print_format=json');
  assert.match(filter(c, m), /measured_I=-25:measured_TP=-15:measured_LRA=5:measured_thresh=-35:offset=0:linear=true/);
  const zeroLra = measured({ lra: 0 });
  assert.match(filter(c, zeroLra), /measured_LRA=0\.01:/);
  assert.equal(zeroLra.lra, 0);
  const input = 'D:/中文 曲库/a ; & quote ".mp3';
  const args = analysisArgs(input, c);
  assert.equal(args[args.indexOf('-i') + 1], input);
  assert.equal(args[args.indexOf('-map') + 1], '0:a:0');
  assert.ok(args.includes('-nostdin'));
  assert.ok(args.includes('-y'));
  assert.ok(args.includes('-xerror'));
  assert.equal(args[args.indexOf('-c:a') + 1], 'pcm_s16le');
  assert.deepEqual(args.slice(-3), ['-f', 'wav', 'NUL']);
  assert.deepEqual(analysisArgs('/音乐/曲.mp3', c).slice(-3), ['-f', 'wav', '/dev/null']);
});

test('probe reads one MP3 audio track, attached cover, and gain-tag names', () => {
  const p = probe();
  p.streams[0].tags = { R128_ALBUM_GAIN: '3', MP3GAIN_UNDO: 'stale' };
  const info = probeInfo(JSON.stringify(p));
  assert.equal(info.sampleRate, 44100);
  assert.equal(info.channels, 2);
  assert.equal(info.coverCount, 1);
  assert.equal(info.duration, 12.03);
  assert.deepEqual(info.tags, ['REPLAYGAIN_TRACK_GAIN', 'iTunNORM', 'R128_ALBUM_GAIN', 'MP3GAIN_UNDO']);
  for (const rate of [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000]) {
    const sample = probe(); sample.streams[0].sample_rate = String(rate);
    assert.equal(probeInfo(JSON.stringify(sample)).sampleRate, rate);
  }
});

test('probe recognizes FFprobe language and description lyric keys without rewriting their values', () => {
  const p = probe();
  p.format.tags = {
    'lyrics-eng': 'same lyric',
    'lyrics-live-zho': '同一歌词',
    'LYRICS-翻译-zho': 'same lyric',
    lyrics_url: 'not embedded lyrics',
  };
  p.streams[0].tags = { 'lyrics-jpn': '同一歌词' };
  const info = probeInfo(JSON.stringify(p));
  // This text-only cross-check may deduplicate values; complete ID3 frames are
  // restored and verified separately, so renderArgs must not synthesize USLT.
  assert.deepEqual(info.lyrics, ['same lyric', '同一歌词']);
  const args = renderArgs('input.mp3', 'output.mp3', config(), measured(), info);
  assert.equal(args.some((arg, i) => /^-metadata(?::|$)/.test(arg) && /^lyrics(?:-|=)/i.test(args[i + 1] || '')), false);
  assert.throws(() => verify(info, { ...info, lyrics: ['same lyric'] }, measured({ i: -15, tp: -2 }), config()), /嵌入歌词丢失/);
});

test('probe rejects video, multiple audio tracks, non-MP3, invalid formats, and nonfinite duration', () => {
  const cases = [];
  let p = probe(); p.streams.push({ ...p.streams[0] }); cases.push(p);
  p = probe(); p.streams[0].codec_name = 'aac'; cases.push(p);
  p = probe(); p.streams[1].disposition.attached_pic = 0; cases.push(p);
  p = probe(); p.streams[0].channels = 6; cases.push(p);
  p = probe(); p.streams[0].sample_rate = '96000'; cases.push(p);
  for (const duration of ['0', '-1', 'Infinity', 'NaN']) { p = probe(); p.format.duration = duration; cases.push(p); }
  cases.push({ streams: [] });
  for (const value of cases) assert.throws(() => probeInfo(JSON.stringify(value)), JSON.stringify(value));
});

test('render preserves tracks, cover, rate and channels; clears gain tags in both metadata scopes', () => {
  const info = audio({ tags: ['REPLAYGAIN_ALBUM_GAIN', 'mp3gain_undo', 'R128_TRACK_GAIN'] });
  const args = renderArgs('中文 输入.mp3', '中文 输出.tmp', config(), measured(), info);
  assert.ok(args.includes('-n'));
  assert.equal(args[args.indexOf('-c:a') + 1], 'libmp3lame');
  assert.equal(args[args.indexOf('-b:a') + 1], '320k');
  assert.equal(args[args.indexOf('-ar') + 1], '44100');
  assert.equal(args[args.indexOf('-ac') + 1], '2');
  assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
  assert.equal(args[args.indexOf('-map_metadata') + 1], '0');
  assert.deepEqual(args.slice(-3), ['-f', 'mp3', '中文 输出.tmp']);
  for (const key of [...info.tags, 'replaygain_track_gain', 'replaygain_track_peak', 'replaygain_album_peak', 'iTunNORM']) {
    for (const scope of ['-metadata', '-metadata:s:a:0']) {
      assert.ok(args.some((arg, i) => arg === scope && args[i + 1] === key + '='), `${scope} ${key}`);
    }
  }
  const low = renderArgs('in', 'out', config(), measured(), audio({ sampleRate: 22050 }));
  assert.equal(low[low.indexOf('-b:a') + 1], '160k');
  const v0 = renderArgs('in', 'out', configure({ encoding: 'v0' }), measured(), audio());
  assert.equal(v0[v0.indexOf('-q:a') + 1], '0');
  assert.equal(v0.includes('-b:a'), false);
});

test('render defaults to ID3v2.3 and can retain source ID3v2.4 framing', () => {
  const implicit = renderArgs('in', 'out', config(), measured(), audio());
  assert.equal(implicit[implicit.indexOf('-id3v2_version') + 1], '3');
  for (const version of [3, 4]) {
    const args = renderArgs('in', 'out', config(), measured(), audio(), version);
    assert.equal(args[args.indexOf('-id3v2_version') + 1], String(version));
    assert.equal(args[args.indexOf('-write_id3v2') + 1], '1');
  }
});

test('verification accepts measured targets and rejects loudness, peak, duration, or stream damage', () => {
  const original = audio(), good = measured({ i: -15, tp: -2 });
  assert.doesNotThrow(() => verify(original, audio(), good, config()));
  assert.doesNotThrow(() => verify(original, audio({ duration: 120.3 }), measured({ i: -15.5, tp: -1.5 }), config()));
  for (const bad of [audio({ duration: 121 }), audio({ sampleRate: 48000 }), audio({ channels: 1 }), audio({ coverCount: 0 })])
    assert.throws(() => verify(original, bad, good, config()), /保留原件/);
  for (const bad of [measured({ i: -14.49, tp: -2 }), measured({ i: -15.51, tp: -2 }), measured({ i: -15, tp: -1.49 })])
    assert.throws(() => verify(original, audio(), bad, config()), /保留原件/);
});
