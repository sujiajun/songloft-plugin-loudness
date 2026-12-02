import test from 'node:test';
import assert from 'node:assert/strict';
import { Reports, reportPath, REPORT_PART_LIMIT } from '../src/reports.ts';

test('large Unicode reports rotate below the host limit without losing records', async () => {
  const files = new Map();
  const fs = {
    async writeFile(path, data) { assert(!files.has(path)); files.set(path, data); },
    async appendFile(path, data) { assert(files.has(path)); files.set(path, files.get(path) + data); },
  };
  const report = new Reports(fs, 'sample-abc123');
  for (let n = 0; n < 300; n++) await report.append({n, file: '中文 空格😀'.repeat(800)});
  assert(report.parts > 2);
  const records = [];
  for (let part = 0; part < report.parts; part++) {
    const data = files.get(reportPath(report.id, part));
    assert(Buffer.byteLength(data) <= REPORT_PART_LIMIT);
    records.push(...data.trim().split('\n').map(line => JSON.parse(line)));
  }
  assert.deepEqual(records.map(x => x.n), Array.from({length:300}, (_,n) => n));
});

test('oversized records are rejected before any file is written', async () => {
  let calls = 0;
  const report = new Reports({async writeFile(){calls++;}, async appendFile(){calls++;}}, 'sample-abc123');
  await assert.rejects(report.append({text:'x'.repeat(REPORT_PART_LIMIT)}), /单条报告过大/);
  assert.equal(calls, 0);
  assert.equal(report.parts, 0);
});

test('report append failure does not advance bookkeeping', async () => {
  const report = new Reports({async writeFile(){}, async appendFile(){throw new Error('disk full');}}, 'sample-abc123');
  assert.equal(await report.append({header:true}), 1);
  await assert.rejects(report.append({file:'track.mp3'}), /disk full/);
  assert.equal(report.parts, 1);
});

test('report identifiers cannot escape the reports directory', () => {
  for(const id of ['../secret','music://x','a/b-abc123','sample-../../']) assert.throws(() => reportPath(id,0));
  for(const part of [-1,0.1,Infinity,NaN]) assert.throws(() => reportPath('sample-abc123',part));
});
