import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_ID3_TAG_BYTES,
  LyricsFormatError,
  LyricsVerificationError,
  mergeAndVerifyLyrics,
  mergeLyricsTag,
  parseLyricsFrames,
  readLyricsTagHeader,
  verifyLyrics,
} from '../src/lyrics.ts';

const enc = new TextEncoder();
const bytes = value => value instanceof Uint8Array ? value : enc.encode(value);
const be32 = n => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const ss = n => new Uint8Array([(n >>> 21) & 127, (n >>> 14) & 127, (n >>> 7) & 127, n & 127]);
const cat = (...parts) => {
  const result = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0;
  for (const part of parts) { result.set(part, at); at += part.length; }
  return result;
};
const frame = (id, payload, version = 3, flags = 0) => cat(
  bytes(id), version === 4 ? ss(payload.length) : be32(payload.length),
  new Uint8Array([(flags >>> 8) & 255, flags & 255]), payload,
);
const uslt = (language, description, lyric, encoding = 3, version = 3) => {
  assert.equal(encoding, 3, 'fixtures use UTF-8 to keep test construction unambiguous');
  return frame('USLT', cat(new Uint8Array([encoding]), bytes(language), bytes(description), new Uint8Array([0]), bytes(lyric)), version);
};
const usltUtf16 = (language, description, lyric, version = 3) => {
  const utf16 = value => {
    const result = new Uint8Array(2 + value.length * 2); result.set([0xff, 0xfe]);
    for (let i = 0; i < value.length; i++) { const code = value.charCodeAt(i); result[2 + i * 2] = code & 255; result[3 + i * 2] = code >>> 8; }
    return result;
  };
  return frame('USLT', cat(new Uint8Array([1]), bytes(language), utf16(description), new Uint8Array([0, 0]), utf16(lyric)), version);
};
const sylt = (language, description, body, version = 3) => frame(
  'SYLT', cat(new Uint8Array([3]), bytes(language), new Uint8Array([2, 1]), bytes(description), new Uint8Array([0]), bytes(body)), version,
);
const tag = (frames, version = 3, padding = 8, flags = 0) => {
  const body = cat(...frames, new Uint8Array(padding));
  const header = cat(bytes('ID3'), new Uint8Array([version, 0, flags]), version === 4 ? ss(body.length) : ss(body.length));
  return cat(header, body);
};

function snapshotTag(frames, version = 3) { return parseLyricsFrames(tag(frames, version)); }

test('parses Chinese, multilingual, multi-description USLT and SYLT without decoding frame bytes', () => {
  const source = tag([
    frame('TIT2', cat(new Uint8Array([3]), bytes('标题'))),
    uslt('zho', '普通话', '第一行 中文歌词\n第二行', 3, 3),
    uslt('eng', 'live', 'line one\nline two', 3, 3),
    sylt('jpn', 'タイム', 'timed payload', 3),
  ], 3, 12);
  const parsed = parseLyricsFrames(source);
  assert.equal(parsed.version, 3);
  assert.equal(parsed.frames.length, 3);
  assert.deepEqual(parsed.frames.map(f => [f.id, f.language, f.description]), [
    ['USLT', 'zho', '普通话'], ['USLT', 'eng', 'live'], ['SYLT', 'jpn', 'タイム'],
  ]);
  assert.deepEqual([...parsed.frames[0].bytes], [...uslt('zho', '普通话', '第一行 中文歌词\n第二行')]);
});

test('decodes UTF-16LE BOM descriptions while preserving their original bytes', () => {
  const sourceFrame = usltUtf16('zho', '中文描述', '第一行\n第二行');
  const parsed = parseLyricsFrames(tag([sourceFrame], 3));
  assert.equal(parsed.frames[0].description, '中文描述');
  assert.deepEqual([...parsed.frames[0].bytes], [...sourceFrame]);
});
test('merges original lyric frames into FFmpeg output and preserves non-lyrics frames', () => {
  const sourceFrames = [uslt('zho', '完整', '中文\n歌词'), uslt('eng', 'alt', 'English')];
  const original = tag(sourceFrames, 3, 20);
  const rendered = tag([
    frame('TIT2', cat(new Uint8Array([3]), bytes('normalized title'))),
    uslt('eng', '', 'FFmpeg collapsed value'),
    frame('TPE1', cat(new Uint8Array([3]), bytes('artist'))),
  ], 3, 10);
  const merged = mergeAndVerifyLyrics(rendered, original);
  const parsed = parseLyricsFrames(merged);
  verifyLyrics(original, merged);
  assert.deepEqual(parsed.frames.map(f => f.description), ['完整', 'alt']);
  assert.match(new TextDecoder().decode(merged), /normalized title/);
  assert.match(new TextDecoder().decode(merged), /artist/);
  assert.equal(merged[0], 0x49);
});

test('source without lyrics removes any stale FFmpeg lyric frame', () => {
  const source = tag([frame('TIT2', cat(new Uint8Array([3]), bytes('plain')))], 3, 4);
  const rendered = tag([frame('TIT2', cat(new Uint8Array([3]), bytes('plain'))), uslt('eng', '', 'stale')], 3, 4);
  const merged = mergeLyricsTag(rendered, source);
  assert.equal(parseLyricsFrames(merged).frames.length, 0);
});

test('parses v2.4 syncsafe frame sizes and footer', () => {
  const sourceFrame = uslt('zho', '描述', '歌词', 3, 4);
  const body = cat(sourceFrame, new Uint8Array(5));
  const footer = cat(bytes('3DI'), new Uint8Array([4, 0, 0x10]), ss(body.length));
  const input = cat(bytes('ID3'), new Uint8Array([4, 0, 0x10]), ss(body.length), body, footer);
  const parsed = parseLyricsFrames(input);
  assert.equal(parsed.version, 4);
  assert.equal(parsed.frames.length, 1);
  assert.equal(parsed.frames[0].description, '描述');
  const merged = mergeLyricsTag(input, parsed);
  assert.equal(parseLyricsFrames(merged).frames[0].bytes.length, sourceFrame.length);
});

test('v2.4 footer stays outside tagSize and audio stays outside the rebuilt prefix', () => {
  const lyric = uslt('eng', 'a', 'line', 3, 4);
  const body = cat(lyric, new Uint8Array(3));
  const footer = cat(bytes('3DI'), new Uint8Array([4, 0, 0x10]), ss(body.length));
  const prefix = cat(bytes('ID3'), new Uint8Array([4, 0, 0x10]), ss(body.length), body, footer);
  const audio = bytes('AUDIO-UNCHANGED');
  const merged = mergeLyricsTag(cat(prefix, audio), parseLyricsFrames(prefix));
  assert.deepEqual(merged, cat(prefix, audio));
  assert.equal(readLyricsTagHeader(prefix).prefixBytes, prefix.length);
  assert.throws(() => parseLyricsFrames(prefix.subarray(0, prefix.length - 1)), /边界/);
  const bad = prefix.slice(); bad[bad.length - 1] ^= 1;
  assert.throws(() => parseLyricsFrames(bad), /footer/);
});

test('v2.3 and v2.4 extended-header sizes use their distinct specifications', () => {
  for (const version of [3, 4]) {
    const extended = version === 3 ? cat(be32(6), new Uint8Array(6)) : cat(ss(6), new Uint8Array([1, 0]));
    const lyric = uslt('eng', 'extended', 'line', 3, version);
    const body = cat(extended, lyric, new Uint8Array(3));
    const prefix = cat(bytes('ID3'), new Uint8Array([version, 0, 0x40]), ss(body.length), body);
    const snapshot = parseLyricsFrames(prefix);
    assert.equal(snapshot.frames.length, 1);
    assert.deepEqual(mergeLyricsTag(prefix, snapshot), prefix);
  }
});

test('bounded header validation counts the complete prefix against the FS limit', () => {
  assert.equal(readLyricsTagHeader(cat(bytes('ID3'), new Uint8Array([4, 0, 0x10]), ss(MAX_ID3_TAG_BYTES - 20))).prefixBytes, MAX_ID3_TAG_BYTES);
  assert.throws(() => readLyricsTagHeader(cat(bytes('ID3'), new Uint8Array([4, 0, 0x10]), ss(MAX_ID3_TAG_BYTES - 19))), /10 MiB/);
  assert.throws(() => readLyricsTagHeader(bytes('ID3')), /不完整/);
});

test('verification rejects dropped, reordered, or modified frames', () => {
  const one = snapshotTag([uslt('zho', 'a', '一'), uslt('eng', 'b', 'two')]);
  const dropped = snapshotTag([uslt('zho', 'a', '一')]);
  assert.throws(() => verifyLyrics(one, dropped), LyricsVerificationError);
  const reordered = snapshotTag([uslt('eng', 'b', 'two'), uslt('zho', 'a', '一')]);
  assert.throws(() => verifyLyrics(one, reordered), /未原样保留/);
  const changed = snapshotTag([uslt('zho', 'a', '改')]);
  assert.throws(() => verifyLyrics(snapshotTag([uslt('zho', 'a', '一')]), changed), LyricsVerificationError);
});

test('rejects unsynchronised, malformed, oversized and version-mismatched tags', () => {
  const unsync = tag([uslt('eng', '', 'x')], 3, 0, 0x80);
  assert.throws(() => parseLyricsFrames(unsync), LyricsFormatError);
  const malformed = cat(bytes('ID3'), new Uint8Array([3, 0, 0]), ss(20), new Uint8Array(10));
  assert.throws(() => parseLyricsFrames(malformed), /边界/);
  const huge = cat(bytes('ID3'), new Uint8Array([3, 0, 0]), ss(MAX_ID3_TAG_BYTES + 1));
  assert.throws(() => parseLyricsFrames(huge), /10 MiB/);
  const v3 = snapshotTag([uslt('zho', '', 'x')], 3);
  const v4 = snapshotTag([uslt('zho', '', 'x', 3, 4)], 4);
  assert.throws(() => mergeLyricsTag(tag([frame('TIT2', cat(new Uint8Array([3]), bytes('x')))], 4), v3), /版本不同/);
  assert.notEqual(v4.version, v3.version);
});
