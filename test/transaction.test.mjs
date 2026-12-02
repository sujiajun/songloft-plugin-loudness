import assert from 'node:assert/strict';
import test from 'node:test';
import { Transactions } from '../src/transaction.ts';

const SOURCE = 'music://中文 专辑/歌曲.mp3';
const TEMP = SOURCE + '.sl-tmp-job-1.tmp';
const BACKUP = SOURCE + '.sl-original';
const JOURNAL = 'pending-commit.json';
const NEXT = JOURNAL + '.next';
const ORIGINAL = 'original MP3 bytes, including tags';
const OUTPUT = 'verified normalized MP3 bytes';
const ORIGINAL_STAT = { size: Buffer.byteLength(ORIGINAL), modTime: 100, isDir: false };
const OUTPUT_STAT = { size: Buffer.byteLength(OUTPUT), modTime: 200, isDir: false };
const move = (from, to) => call => call.args[0] === from && call.args[1] === to;
const pathIs = path => call => call.args[0] === path;

// The real bridge calls MoveFile/os.Rename, which can replace an existing target.
// Do not accidentally make these tests safe by giving the fake no-replace rename.
class FaultFS {
  files = new Map();
  rules = [];
  calls = [];
  mutations = [];
  clock = 1000;

  constructor(snapshot) {
    if (snapshot) this.files = new Map(snapshot.map(([path, value]) => [path, { ...value }]));
  }
  put(path, data, stat = {}) {
    this.files.set(path, { data, size: Buffer.byteLength(data), modTime: ++this.clock, isDir: false, ...stat });
  }
  snapshot() { return [...this.files].map(([path, value]) => [path, { ...value }]); }
  data(path) { return this.files.get(path)?.data; }
  on(op, match, effect, { phase = 'before', times = 1 } = {}) {
    this.rules.push({ op, match, effect, phase, times });
  }
  fail(op, match, message, options) {
    this.on(op, match, () => { throw new Error(message); }, options);
  }
  apply(phase, call) {
    for (const rule of this.rules) {
      if (rule.times && rule.phase === phase && rule.op === call.op && rule.match(call)) {
        rule.times--;
        rule.effect(this, call);
      }
    }
  }
  async invoke(op, args, action) {
    const call = { op, args };
    this.calls.push(call);
    this.apply('before', call);
    const result = action();
    if (op === 'rename' || op === 'writeFile') this.mutations.push({ call, snapshot: this.snapshot() });
    this.apply('after', call);
    return result;
  }
  require(path) {
    const value = this.files.get(path);
    if (!value) throw Object.assign(new Error('ENOENT: ' + path), { code: 'ENOENT' });
    return value;
  }
  async exists(path) { return this.invoke('exists', [path], () => this.files.has(path)); }
  async stat(path) {
    return this.invoke('stat', [path], () => {
      const { size, modTime, isDir } = this.require(path);
      return { size, modTime, isDir };
    });
  }
  async readFile(path) { return this.invoke('readFile', [path], () => this.require(path).data); }
  async writeFile(path, data) { return this.invoke('writeFile', [path, data], () => this.put(path, data)); }
  async rename(from, to) {
    return this.invoke('rename', [from, to], () => {
      const value = this.require(from);
      this.files.set(to, value);
      this.files.delete(from);
    });
  }
}

function fixture({ journal = true } = {}) {
  const fs = new FaultFS();
  fs.put(SOURCE, ORIGINAL, ORIGINAL_STAT);
  fs.put(TEMP, OUTPUT, OUTPUT_STAT);
  if (journal) fs.put(JOURNAL, '{}');
  return fs;
}
function journal({ legacy = false, ...overrides } = {}) {
  return { source: SOURCE, temp: TEMP, backup: BACKUP, original: ORIGINAL_STAT,
    ...(legacy ? {} : { output: OUTPUT_STAT }), at: '2026-12-01T00:00:00.000Z', ...overrides };
}
function pending(fs, options) { fs.put(JOURNAL, JSON.stringify(journal(options))); }
function commit(fs, check = () => {}) {
  return new Transactions(fs).commit(SOURCE, TEMP, BACKUP, ORIGINAL_STAT, check);
}
function audioMoves(fs) { return fs.calls.filter(call => call.op === 'rename' && call.args[0] !== NEXT); }
function assertOriginalAtSource(fs) { assert.equal(fs.data(SOURCE), ORIGINAL); }
function assertInstalled(fs) {
  assert.equal(fs.data(SOURCE), OUTPUT);
  assert.equal(fs.data(BACKUP), ORIGINAL);
  assert.equal(fs.files.has(TEMP), false);
}
async function assertClear(fs) { assert.equal(await new Transactions(fs).read(), null); }
async function assertBlocksNext(fs) {
  const before = fs.snapshot();
  await assert.rejects(new Transactions(fs).commit('music://next.mp3', 'music://next.mp3.sl-tmp-next.tmp',
    'music://next.mp3.sl-original', ORIGINAL_STAT, () => {}), /未完成|日志无效|JSON/);
  assert.deepEqual(fs.snapshot(), before, 'a pending/invalid journal must block without any file mutation');
}
async function assertUncertain(fs, pattern) {
  const before = fs.snapshot();
  await assert.rejects(new Transactions(fs).recover(), pattern);
  assert.deepEqual(fs.snapshot(), before, 'uncertain recovery must preserve all files and the journal');
  await assertBlocksNext(fs);
}

// Ordinary success establishes the baseline for every fault injection below.
test('commit installs only the verified output and retains the exact original backup', async () => {
  const fs = fixture();
  await commit(fs);
  assertInstalled(fs);
  await assertClear(fs);
  const published = fs.mutations.find(({ call }) => call.op === 'writeFile' && call.args[1] !== '{}');
  assert.deepEqual(JSON.parse(published.call.args[1]).output, OUTPUT_STAT);
});

for (const checkpoint of [1, 2, 3]) {
  test(`cancellation at checkpoint ${checkpoint} leaves the original and no pending transaction`, async () => {
    const fs = fixture();
    let checks = 0;
    await assert.rejects(commit(fs, () => { if (++checks === checkpoint) throw new Error('cancelled'); }), /cancelled/);
    assert.equal(checks, checkpoint);
    assertOriginalAtSource(fs);
    assert.equal(fs.data(TEMP), OUTPUT);
    assert.equal(fs.files.has(BACKUP), false);
    assert.equal(audioMoves(fs).length, 0);
    await assertClear(fs);
  });
}

for (const [name, op, match] of [
  ['journal data write', 'writeFile', pathIs(NEXT)],
  ['journal publication', 'rename', move(NEXT, JOURNAL)],
  ['post-journal source check', 'stat', pathIs(SOURCE)],
]) {
  test(`cancellation during ${name} is handled before moving the original`, async () => {
    const fs = fixture();
    let cancelled = false;
    // Only arm the source-stat hook once the pending journal has been published.
    if (op === 'stat') fs.on('rename', move(NEXT, JOURNAL), () => fs.on(op, match, () => { cancelled = true; }));
    else fs.on(op, match, () => { cancelled = true; });
    await assert.rejects(commit(fs, () => { if (cancelled) throw new Error('cancelled'); }), /cancelled/);
    assertOriginalAtSource(fs);
    assert.equal(audioMoves(fs).length, 0);
    await assertClear(fs);
  });
}

for (const [name, match] of [
  ['original rename', move(SOURCE, BACKUP)],
  ['output rename', move(TEMP, SOURCE)],
]) {
  test(`cancellation arriving after the ${name} starts cannot strand the original`, async () => {
    const fs = fixture();
    let cancelled = false, checks = 0;
    fs.on('rename', match, () => { cancelled = true; }, { phase: 'after' });
    await commit(fs, () => { checks++; if (cancelled) throw new Error('cancelled'); });
    assert.equal(checks, 3);
    assertInstalled(fs);
    await assertClear(fs);
  });
}

test('a pre-existing backup is never overwritten', async () => {
  const fs = fixture();
  fs.put(BACKUP, 'existing backup that belongs to someone else');
  const before = fs.snapshot();
  await assert.rejects(commit(fs), /备份已存在/);
  assert.deepEqual(fs.snapshot(), before);
  assert.equal(audioMoves(fs).length, 0);
});

test('a changed original is rejected before writing any journal', async () => {
  const fs = fixture();
  fs.put(SOURCE, 'externally edited MP3', { modTime: 101 });
  const before = fs.snapshot();
  await assert.rejects(commit(fs), /原文件被修改/);
  assert.deepEqual(fs.snapshot(), before);
  assert.equal(fs.mutations.length, 0);
});

for (const [name, stat] of [
  ['empty output', { size: 0 }],
  ['directory output', { isDir: true }],
  ['non-finite output timestamp', { modTime: NaN }],
]) {
  test(`${name} cannot be committed`, async () => {
    const fs = fixture();
    fs.put(TEMP, OUTPUT, { ...OUTPUT_STAT, ...stat });
    const before = fs.snapshot();
    await assert.rejects(commit(fs), /临时结果/);
    assert.deepEqual(fs.snapshot(), before);
  });
}

test('invalid backup/temp paths are rejected before moving or journaling the original', async () => {
  const fs = fixture();
  const unsafeTemp = SOURCE + '.sl-tmp-nested/other.tmp';
  fs.put(unsafeTemp, OUTPUT, OUTPUT_STAT);
  const before = fs.snapshot();
  await assert.rejects(new Transactions(fs).commit(SOURCE, TEMP, SOURCE, ORIGINAL_STAT, () => {}), /备份已存在|路径/);
  await assert.rejects(new Transactions(fs).commit(SOURCE, TEMP, BACKUP + '.wrong', ORIGINAL_STAT, () => {}), /路径/);
  await assert.rejects(new Transactions(fs).commit(SOURCE, unsafeTemp, BACKUP, ORIGINAL_STAT, () => {}), /路径/);
  assert.deepEqual(fs.snapshot(), before);
});

test('an original changed after journal publication stays untouched and keeps the journal', async () => {
  const fs = fixture();
  fs.on('rename', move(NEXT, JOURNAL), () => fs.put(SOURCE, 'external edit after journal publication'), { phase: 'after' });
  await assert.rejects(commit(fs), /自动恢复未完成/);
  assert.equal(fs.data(SOURCE), 'external edit after journal publication');
  assert.equal(fs.files.has(BACKUP), false);
  assert.equal(fs.data(TEMP), OUTPUT);
  assert.ok(await new Transactions(fs).read());
  await assertBlocksNext(fs);
});

for (const sameIdentity of [false, true]) {
  test(`a backup conflict after journaling is retained even when its original stat matches: ${sameIdentity}`, async () => {
    const fs = fixture();
    fs.on('rename', move(NEXT, JOURNAL), () => fs.put(BACKUP,
      sameIdentity ? ORIGINAL : 'unrelated backup', sameIdentity ? ORIGINAL_STAT : {}), { phase: 'after' });
    await assert.rejects(commit(fs), /自动恢复未完成/);
    assertOriginalAtSource(fs);
    assert.equal(fs.data(BACKUP), sameIdentity ? ORIGINAL : 'unrelated backup');
    assert.equal(audioMoves(fs).length, 0);
    await assertBlocksNext(fs);
  });
}

for (const [name, match, phase] of [
  ['before moving the original', move(SOURCE, BACKUP), 'before'],
  ['after moving the original but before receiving its reply', move(SOURCE, BACKUP), 'after'],
  ['before installing the output', move(TEMP, SOURCE), 'before'],
]) {
  test(`rename failure ${name} restores/retains the original and allows a safe retry`, async () => {
    const fs = fixture();
    fs.fail('rename', match, 'injected rename failure', { phase });
    await assert.rejects(commit(fs), /injected rename failure/);
    assertOriginalAtSource(fs);
    assert.equal(fs.files.has(BACKUP), false);
    assert.equal(fs.data(TEMP), OUTPUT);
    await assertClear(fs);
    await commit(fs);
    assertInstalled(fs);
  });
}

test('a lost reply after output rename recognizes the installed output without replacing it again', async () => {
  const fs = fixture();
  fs.fail('rename', move(TEMP, SOURCE), 'lost output rename reply', { phase: 'after' });
  await assert.rejects(commit(fs), /lost output rename reply/);
  assertInstalled(fs);
  await assertClear(fs);
  assert.equal(audioMoves(fs).length, 2, 'recovery must not overwrite the installed output with the backup');
});

test('rollback rename failure blocks another commit and a fresh Transactions instance can recover', async () => {
  const fs = fixture();
  fs.fail('rename', move(TEMP, SOURCE), 'output rename failure');
  fs.fail('rename', move(BACKUP, SOURCE), 'rollback rename failure');
  await assert.rejects(commit(fs), /自动恢复未完成.*rollback rename failure/);
  assert.equal(fs.files.has(SOURCE), false);
  assert.equal(fs.data(BACKUP), ORIGINAL);
  assert.equal(fs.data(TEMP), OUTPUT);
  await assertBlocksNext(fs);
  const restarted = new FaultFS(fs.snapshot());
  assert.match(await new Transactions(restarted).recover(), /已恢复原件/);
  assertOriginalAtSource(restarted);
  assert.equal(restarted.data(TEMP), OUTPUT);
  await assertClear(restarted);
});

for (const [name, op, match] of [
  ['journal data write', 'writeFile', pathIs(NEXT)],
  ['journal publication', 'rename', move(NEXT, JOURNAL)],
]) {
  test(`failure of the initial ${name} cannot move an original`, async () => {
    const fs = fixture();
    fs.fail(op, match, 'initial journal failure');
    await assert.rejects(commit(fs), /initial journal failure/);
    assertOriginalAtSource(fs);
    assert.equal(audioMoves(fs).length, 0);
    await assertClear(fs);
    // An unpublished .next is overwritten by a later transaction, never replayed.
    await commit(fs);
    assertInstalled(fs);
  });
}

test('a torn .next journal preserves the published journal and the original', async () => {
  const fs = fixture();
  fs.on('writeFile', pathIs(NEXT), () => {
    fs.put(NEXT, '{"source":');
    throw new Error('short journal write');
  });
  await assert.rejects(commit(fs), /short journal write/);
  assertOriginalAtSource(fs);
  assert.equal(fs.data(JOURNAL), '{}');
  assert.equal(fs.data(NEXT), '{"source":');
  await assertClear(fs);
  await commit(fs);
  assertInstalled(fs);
});

test('a lost reply after initial journal publication blocks until recovery confirms the original', async () => {
  const fs = fixture();
  fs.fail('rename', move(NEXT, JOURNAL), 'lost journal publication reply', { phase: 'after' });
  await assert.rejects(commit(fs), /lost journal publication reply/);
  assertOriginalAtSource(fs);
  assert.equal(audioMoves(fs).length, 0);
  await assertBlocksNext(fs);
  const restarted = new FaultFS(fs.snapshot());
  assert.match(await new Transactions(restarted).recover(), /尚未移动原件|已回滚/);
  assertOriginalAtSource(restarted);
  await assertClear(restarted);
});

for (const stage of ['committed', 'rolled back']) {
  for (const op of ['writeFile', 'rename']) {
    test(`${stage}: failure to ${op} the cleared journal retains a recoverable pending record`, async () => {
      const fs = fixture();
      if (stage === 'rolled back') fs.fail('rename', move(TEMP, SOURCE), 'output rename failure');
      fs.on('rename', move(NEXT, JOURNAL), () => {
        fs.fail(op, op === 'writeFile' ? pathIs(NEXT) : move(NEXT, JOURNAL), 'clear journal failure');
      }, { phase: 'after' });
      await assert.rejects(commit(fs), /clear journal failure/);
      if (stage === 'committed') assertInstalled(fs);
      else assertOriginalAtSource(fs);
      assert.ok(await new Transactions(fs).read());
      await assertBlocksNext(fs);
      const restarted = new FaultFS(fs.snapshot());
      assert.ok(await new Transactions(restarted).recover());
      if (stage === 'committed') assertInstalled(restarted);
      else assertOriginalAtSource(restarted);
      await assertClear(restarted);
    });
  }
}

test('an original changed in the first rename window cannot be silently installed over', async () => {
  const fs = fixture();
  fs.on('rename', move(SOURCE, BACKUP), () => fs.put(SOURCE, 'edited just before moving the original'));
  await assert.rejects(commit(fs), /自动恢复未完成/);
  assert.equal(fs.files.has(SOURCE), false);
  assert.equal(fs.data(BACKUP), 'edited just before moving the original');
  assert.equal(fs.data(TEMP), OUTPUT);
  await assertBlocksNext(fs);
});

test('a temporary output changed after moving the original causes a safe rollback', async () => {
  const fs = fixture();
  fs.on('rename', move(SOURCE, BACKUP), () => fs.put(TEMP, 'unverified replacement output'), { phase: 'after' });
  await assert.rejects(commit(fs), /临时结果被修改/);
  assertOriginalAtSource(fs);
  assert.equal(fs.data(TEMP), 'unverified replacement output');
  assert.equal(fs.files.has(BACKUP), false);
  await assertClear(fs);
});

test('a source recreated after moving the original is preserved together with backup, output and journal', async () => {
  const fs = fixture();
  fs.on('rename', move(SOURCE, BACKUP), () => fs.put(SOURCE, 'another program recreated the path'), { phase: 'after' });
  await assert.rejects(commit(fs), /自动恢复未完成/);
  assert.equal(fs.data(SOURCE), 'another program recreated the path');
  assert.equal(fs.data(BACKUP), ORIGINAL);
  assert.equal(fs.data(TEMP), OUTPUT);
  assert.equal(audioMoves(fs).length, 1);
  await assertBlocksNext(fs);
});

test('a host copy/remove fallback that leaves the temp cannot be marked complete', async () => {
  const fs = fixture();
  fs.on('rename', move(TEMP, SOURCE), () => fs.put(TEMP, OUTPUT, OUTPUT_STAT), { phase: 'after' });
  await assert.rejects(commit(fs), /无法确认/);
  assert.equal(fs.data(SOURCE), OUTPUT);
  assert.equal(fs.data(BACKUP), ORIGINAL);
  assert.equal(fs.data(TEMP), OUTPUT);
  await assertBlocksNext(fs);
});

test('post-install source changes are detected before clearing the pending journal', async () => {
  const fs = fixture();
  fs.on('rename', move(TEMP, SOURCE), () => fs.put(SOURCE, 'external change after output install'), { phase: 'after' });
  await assert.rejects(commit(fs), /无法确认/);
  assert.equal(fs.data(SOURCE), 'external change after output install');
  assert.equal(fs.data(BACKUP), ORIGINAL);
  await assertBlocksNext(fs);
});

test('fresh recovery handles every completed file mutation of a successful transaction', async t => {
  const fs = fixture();
  await commit(fs);
  assert.equal(fs.mutations.length, 6);
  for (const [index, { call, snapshot }] of fs.mutations.entries()) {
    await t.test(`restart after mutation ${index + 1}: ${call.op} ${call.args[0]}`, async () => {
      const restarted = new FaultFS(snapshot);
      const outputInstalled = index >= 3;
      await new Transactions(restarted).recover();
      if (outputInstalled) assertInstalled(restarted);
      else {
        assertOriginalAtSource(restarted);
        assert.equal(restarted.files.has(BACKUP), false);
        assert.equal(restarted.data(TEMP), OUTPUT);
      }
      await assertClear(restarted);
    });
  }
});

test('recovery also works when no journal existed before the first transaction', async () => {
  const fs = fixture({ journal: false });
  await commit(fs);
  const restarted = new FaultFS(fs.mutations[2].snapshot);
  assert.match(await new Transactions(restarted).recover(), /已恢复原件/);
  assertOriginalAtSource(restarted);
  await assertClear(restarted);
});

test('a missing journal and a published empty object are both idle states', async () => {
  for (const fs of [fixture({ journal: false }), fixture()]) {
    assert.equal(await new Transactions(fs).recover(), '');
    assert.equal(fs.mutations.length, 0);
  }
});

test('legacy journal without output identity is safely cleared while the original is unchanged', async () => {
  const fs = fixture(); pending(fs, { legacy: true });
  assert.match(await new Transactions(fs).recover(), /尚未移动原件|已回滚/);
  assertOriginalAtSource(fs);
  await assertClear(fs);
});

test('legacy journal without output identity can still restore a missing original', async () => {
  const fs = fixture(); pending(fs, { legacy: true });
  fs.files.set(BACKUP, fs.files.get(SOURCE)); fs.files.delete(SOURCE);
  assert.match(await new Transactions(fs).recover(), /已恢复原件/);
  assertOriginalAtSource(fs);
  await assertClear(fs);
});

for (const [name, setup, pattern] of [
  ['changed source with no backup', fs => fs.put(SOURCE, 'changed original'), /原路径已变化/],
  ['source directory with no backup', fs => fs.put(SOURCE, 'directory placeholder', { isDir: true }), /原路径已变化/],
  ['both source and backup missing', fs => fs.files.delete(SOURCE), /均不存在/],
  ['mismatched backup with source missing', fs => { fs.files.delete(SOURCE); fs.put(BACKUP, 'foreign backup'); }, /备份与替换日志不一致/],
  ['mismatched backup with source present', fs => fs.put(BACKUP, 'foreign backup'), /备份与替换日志不一致/],
  ['source recreated alongside backup and temp', fs => { fs.put(BACKUP, ORIGINAL, ORIGINAL_STAT); fs.put(SOURCE, 'foreign occupant'); }, /无法确认/],
  ['correct-looking output but temp still present', fs => { fs.put(BACKUP, ORIGINAL, ORIGINAL_STAT); fs.put(SOURCE, OUTPUT, OUTPUT_STAT); }, /无法确认/],
  ['output changed after commit', fs => { fs.put(BACKUP, ORIGINAL, ORIGINAL_STAT); fs.put(SOURCE, 'changed output'); fs.files.delete(TEMP); }, /无法确认/],
  ['legacy source plus backup without output identity', fs => { pending(fs, { legacy: true }); fs.put(BACKUP, ORIGINAL, ORIGINAL_STAT); fs.put(SOURCE, OUTPUT, OUTPUT_STAT); fs.files.delete(TEMP); }, /无法确认/],
]) {
  test(`uncertain recovery preserves everything and blocks: ${name}`, async () => {
    const fs = fixture(); pending(fs); setup(fs);
    await assertUncertain(fs, pattern);
  });
}

test('recovery rechecks an occupied source before restoring the backup', async () => {
  const fs = fixture(); pending(fs);
  fs.files.set(BACKUP, fs.files.get(SOURCE)); fs.files.delete(SOURCE);
  fs.on('stat', pathIs(BACKUP), () => fs.put(SOURCE, 'new occupant during recovery'), { phase: 'after' });
  await assert.rejects(new Transactions(fs).recover(), /原路径被其他程序占用/);
  assert.equal(fs.data(SOURCE), 'new occupant during recovery');
  assert.equal(fs.data(BACKUP), ORIGINAL);
  assert.equal(audioMoves(fs).length, 0);
  await assertBlocksNext(fs);
});

test('recovery cannot clear a journal if rollback leaves both original and backup', async () => {
  const fs = fixture(); pending(fs);
  fs.files.set(BACKUP, fs.files.get(SOURCE)); fs.files.delete(SOURCE);
  fs.on('rename', move(BACKUP, SOURCE), () => fs.put(BACKUP, ORIGINAL, ORIGINAL_STAT), { phase: 'after' });
  await assert.rejects(new Transactions(fs).recover(), /恢复结果不确定/);
  assertOriginalAtSource(fs);
  assert.equal(fs.data(BACKUP), ORIGINAL);
  await assertBlocksNext(fs);
});

for (const [name, value] of [
  ['truncated JSON', '{"source":'],
  ['array masquerading as a cleared journal', '[]'],
  ['null journal', 'null'],
  ['string-valued size', JSON.stringify(journal({ original: { ...ORIGINAL_STAT, size: '123' } }))],
  ['directory original', JSON.stringify(journal({ original: { ...ORIGINAL_STAT, isDir: true } }))],
  ['unsafe temp suffix', JSON.stringify(journal({ temp: SOURCE + '.sl-tmp-a/other.tmp' }))],
  ['invalid output identity', JSON.stringify(journal({ output: { ...OUTPUT_STAT, size: 0 } }))],
  ['unrelated backup path', JSON.stringify(journal({ backup: SOURCE + '.wrong' }))],
]) {
  test(`invalid journal cannot be erased or bypassed: ${name}`, async () => {
    const fs = fixture(); fs.put(JOURNAL, value);
    await assertUncertain(fs, /日志无效|JSON/);
  });
}

test('a single failure before or after any bridge call preserves an original and permits only verified recovery', async () => {
  const normal = fixture();
  await commit(normal);
  for (const phase of ['before', 'after']) {
    for (const [index, call] of normal.calls.entries()) {
      const fs = fixture();
      const label = `${phase} call ${index + 1}: ${call.op} ${call.args[0]}`;
      fs.fail(call.op, () => fs.calls.length === index + 1, label, { phase });
      await assert.rejects(commit(fs), error => error.message.includes(label), label);
      assert.ok(fs.data(SOURCE) === ORIGINAL || fs.data(BACKUP) === ORIGINAL, label + ': original must survive');
      if (await new Transactions(fs).read()) {
        await assertBlocksNext(fs);
        const restarted = new FaultFS(fs.snapshot());
        await new Transactions(restarted).recover();
        await assertClear(restarted);
        if (restarted.data(SOURCE) !== ORIGINAL) assertInstalled(restarted);
      } else if (fs.data(SOURCE) !== ORIGINAL) assertInstalled(fs);
    }
  }
});

test('journal read/stat failures propagate without clearing the pending record', async () => {
  for (const op of ['readFile', 'stat']) {
    const fs = fixture(); pending(fs);
    fs.fail(op, pathIs(op === 'readFile' ? JOURNAL : SOURCE), 'injected read/stat failure');
    const before = fs.snapshot();
    await assert.rejects(new Transactions(fs).recover(), /injected read\/stat failure/);
    assert.deepEqual(fs.snapshot(), before);
    await assertBlocksNext(fs);
  }
});
