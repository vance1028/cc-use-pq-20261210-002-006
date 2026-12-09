import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { BenchImage } from '../capture/elf-image.mjs';
import { decodeCapture, encodeCapture } from '../capture/frames.mjs';
import { normalizeRecording } from '../capture/recorder.mjs';
import { sha256 } from '../contracts.mjs';
import { checked, compile, sample } from '../fixtures/bench-fixture.mjs';

let dir;
let baseline;
let shifted;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'capture-native-'));
  baseline = compile(dir, 0);
  shifted = compile(dir, 5);
});

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('ELF 构建摘要和实际运行中报告的程序地址可交叉核对', () => {
  const contents = sample(baseline);
  const desc = baseline.image.describe();
  const event = contents.records.find(row => row.type === 'drive');
  const section = desc.functions.find(row => row.name === 'ls_drive');
  assert.equal(desc.digest, sha256(baseline.bytes));
  assert.equal(desc.machine, 'x86_64');
  assert.equal(BigInt(section.begin), event.pc);
  assert.equal(baseline.image.identify(event.pc).name, 'ls_drive');
  assert.equal(baseline.image.identify(event.pc + 1n).displacement, '0x1');
  assert.equal(baseline.image.identify(BigInt(section.end)).state, 'unresolved-symbol');
  assert.equal(baseline.image.identify(0n).state, 'outside-image');
  assert.notEqual(shifted.image.buildId, desc.build);
});

test('解析与执行均来自自有构建，剥离后仍知道构建但归属不明', () => {
  const file = join(dir, 'without-symbols.elf');
  checked('objcopy', ['--strip-all', baseline.file, file]);
  const stripped = new BenchImage(readFileSync(file));
  const original = baseline.image.describe();
  assert.equal(stripped.buildId, original.build);
  assert.notEqual(stripped.digest, original.digest);
  assert.deepEqual(stripped.describe().functions, []);
  const drive = sample(baseline).records.find(row => row.type === 'drive');
  assert.equal(stripped.identify(drive.pc).state, 'unresolved-symbol');
});

test('不接受截断头、非小端、非 PIE 和越界段表', () => {
  const header = Buffer.from(baseline.bytes);
  assert.throws(() => new BenchImage(header.subarray(0, 24)), { code: 'invalid-elf' });
  header[5] = 2;
  assert.throws(() => new BenchImage(header), /小端/);
  header[5] = 1;
  header.writeUInt16LE(2, 16);
  assert.throws(() => new BenchImage(header), /PIE/);
  header.writeUInt16LE(3, 16);
  header.writeBigUInt64LE(0xfffffffffffffff0n, 32);
  assert.throws(() => new BenchImage(header), /程序头/);
});

test('大于 JS 准确整数上界的两个时钟仍可完整入账', () => {
  const fixture = sample(baseline);
  const capture = decodeCapture(fixture.packet);
  assert.equal(capture.build, baseline.image.buildId);
  assert.equal(capture.rate, 1000);
  assert.equal(capture.records.length, 18);
  assert.ok(capture.records[0].tick > BigInt(Number.MAX_SAFE_INTEGER));
  assert.notEqual(capture.records[0].tick, capture.records[1].tick);
  assert.deepEqual(capture.records.map(({ seq, ...info }) => info), fixture.records);
  assert.ok(encodeCapture(capture.build, capture.rate, capture.records).equals(fixture.packet));
});

test('包长、标志、序号、时钟逆行都在入账前报错', () => {
  const data = sample(baseline).packet;
  assert.throws(() => decodeCapture(data.subarray(0, -1)), /文件长度/);
  const changed = Buffer.from(data);
  changed[36] = 1;
  assert.throws(() => decodeCapture(changed), /保留位/);
  changed[36] = 0;
  changed[40] = 4;
  assert.throws(() => decodeCapture(changed), /序号/);
  changed[40] = 1;
  changed.writeBigUInt64LE(1n, 40 + 2 * 40 + 8);
  assert.throws(() => decodeCapture(changed), /时钟逆行/);
});

test('载荷类型和身份字段互斥，控制样本不能伪装成传感器观测', () => {
  const { records } = sample(baseline);
  const changed = structuredClone(records);
  changed[0].lane = 1;
  assert.throws(() => encodeCapture(baseline.image.buildId, 1000, changed), /校时记录/);
  changed[0].lane = 0;
  changed[3].reference = 4n;
  assert.throws(() => encodeCapture(baseline.image.buildId, 1000, changed), /仅校时/);
  changed[3].reference = 0n;
  const drive = changed.find(row => row.type === 'drive');
  drive.pc = 0n;
  assert.throws(() => encodeCapture(baseline.image.buildId, 1000, changed), /程序地址/);
  drive.pc = 0x1200n;
  drive.source = 'sensor';
  assert.throws(() => encodeCapture(baseline.image.buildId, 1000, changed), /程序地址/);
});

test('接收真实采集文本得到稳定档案，提交未知程序地址时仍保留证据', () => {
  const { observed, packet } = sample(baseline);
  const clean = normalizeRecording(Buffer.from(observed), baseline.bytes, 1000);
  assert.equal(clean.summary.unresolved, 0);
  assert.equal(clean.summary.records, 18);
  assert.deepEqual(clean.summary.bySource, { sensor: 10, firmware: 8 });
  assert.ok(clean.bytes.equals(packet));
  const lines = observed.trimEnd().split('\n');
  const item = lines[4].split(' ');
  item[5] = '1';
  lines[4] = item.join(' ');
  const unclear = normalizeRecording(Buffer.from(lines.join('\r\n')), baseline.bytes, 1000);
  assert.equal(unclear.summary.unresolved, 1);
  assert.deepEqual(unclear.summary.examples, [{ seq: 5, reason: 'outside-image', address: '0x1' }]);
  assert.equal(decodeCapture(unclear.bytes).records[4].pc, 1n);
});

test('残缺一列、额外空行以及越界字节都不能产生新采集文件', () => {
  const lines = sample(baseline).observed.trimEnd().split('\n');
  const bad = [];
  bad.push(Buffer.from(lines[0].split(' ').slice(0, -1).join(' ')));
  bad.push(Buffer.from(lines.slice(0, 2).join('\n') + '\n\n'));
  bad.push(Buffer.from([255, 254, 2, 3]));
  const cases = [/八列/, /八列/, /UTF-8/];
  for (const [index, file] of bad.entries()) {
    assert.throws(() => normalizeRecording(file, baseline.bytes, 1000), cases[index]);
  }
});
