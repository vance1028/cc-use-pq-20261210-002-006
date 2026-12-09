import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { archiveFile, loadFile } from '../vault/files.mjs';
import { inspectProof, produceProof, proofLimit, replayProof } from '../vault/proof.mjs';
import { explain } from '../vault/paired-trial.mjs';
import { sha256 } from '../contracts.mjs';
import { cli, compile, plan, populate, sample } from '../fixtures/bench-fixture.mjs';

let root;
let normal;
let candidate;
let packet;
let shifted;
const entry = fileURLToPath(new URL('../bin/lockscope.mjs', import.meta.url));

before(() => {
  root = mkdtempSync(join(tmpdir(), 'vault-native-'));
  normal = compile(root, 0);
  candidate = compile(root, 5);
  packet = sample(normal).packet;
  shifted = sample(candidate).packet;
});

after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function proof(alternative = plan) {
  return produceProof(alternative, packet, normal.bytes, shifted, candidate.bytes);
}

function relayout(bytes, edit) {
  const payload = Buffer.from(bytes.subarray(0, -32));
  edit(payload);
  return Buffer.concat([payload, Buffer.from(sha256(payload), 'hex')]);
}

test('计划无关的 JSON 属性排列不会影响证据摘要和报告', () => {
  const primary = proof();
  const reversed = Object.fromEntries(Object.entries(plan).reverse());
  reversed.feedback = { ...plan.feedback, finish: ['ls_cancel', 'ls_finish'] };
  const identical = proof(reversed);
  assert.equal(identical.digest, primary.digest);
  assert.equal(sha256(primary.bytes), primary.digest);
  assert.deepEqual(replayProof(primary.bytes, primary.digest).report, primary.report);
  const manifest = inspectProof(primary.bytes, primary.digest);
  assert.equal(manifest.baseline.elf, sha256(normal.bytes));
  assert.equal(manifest.baseline.capture, sha256(packet));
  assert.equal(manifest.candidate.build, candidate.image.buildId);
  assert.equal(manifest.plan, primary.report.plan);
});

test('外部摘要与档案自身核验都不能被重新写尾校验和绕开', () => {
  const primary = proof();
  const corrupt = Buffer.from(primary.bytes);
  corrupt[corrupt.length - 35] ^= 1;
  assert.throws(() => replayProof(corrupt, primary.digest), { code: 'proof-mismatch' });
  assert.throws(() => replayProof(corrupt), { code: 'invalid-proof' });
  const planted = relayout(primary.bytes, payload => { payload[payload.length - 27] ^= 1; });
  assert.throws(() => replayProof(planted), { code: 'proof-report-mismatch' });
  assert.throws(() => replayProof(planted, sha256(planted)), { code: 'proof-report-mismatch' });
});

test('破损字段边界即使自带有效摘要也不会进入回放', () => {
  const primary = proof();
  const outside = relayout(primary.bytes, value => value.writeUInt32LE(0x7fffffff, 8));
  assert.throws(() => inspectProof(outside, sha256(outside)), /长度无效/);
  const unsupported = relayout(primary.bytes, value => value.writeUInt16LE(2, 4));
  assert.throws(() => replayProof(unsupported), /格式未知/);
  const extra = Buffer.concat([primary.bytes.subarray(0, -32), Buffer.from([71])]);
  const appended = Buffer.concat([extra, Buffer.from(sha256(extra), 'hex')]);
  assert.throws(() => replayProof(appended), /多余数据/);
});

test('原记录编号能定位比较所用程序地址和原校时基准', () => {
  const { report } = proof();
  const drive = explain(report, 'candidate', 5);
  assert.equal(drive.side, 'candidate');
  assert.equal(drive.scope, 'cycle');
  assert.equal(drive.lane, 1);
  assert.equal(drive.record.image.name, 'ls_drive');
  assert.deepEqual(drive.decisionEvidence, [{ stage: 'drive', state: 'diverged' }]);
  const source = explain(report, 'candidate', drive.record.anchors[0]);
  assert.equal(source.record.source, 'firmware');
  assert.equal(source.scope, 'clock');
  assert.equal(source.record.ns, '1000000000');
  assert.throws(() => explain(report, 'ignored', 1), { code: 'usage' });
  assert.throws(() => explain(report, 'baseline', 541), { code: 'record-not-found' });
});

test('档案写入和重试保留先前证据，失败不残留中间文件', () => {
  const dest = join(root, 'frozen.lockproof');
  const original = proof();
  const replacement = proof({ ...plan, maxPhaseDeltaNs: '4000' });
  assert.equal(archiveFile(dest, original.bytes, proofLimit).state, 'created');
  assert.deepEqual(archiveFile(dest, original.bytes, proofLimit), {
    state: 'duplicate', digest: original.digest
  });
  assert.throws(() => archiveFile(dest, replacement.bytes, proofLimit), { code: 'archive-conflict' });
  assert.ok(loadFile(dest, proofLimit).equals(original.bytes));
  assert.ok(!readdirSync(root).some(name => name.endsWith('.tmp')));
  assert.throws(() => loadFile(dest, 3), { code: 'file-limit' });
  assert.throws(() => loadFile(root, proofLimit), { code: 'file-limit' });
});

function runInParallel(args) {
  const env = { ...process.env };
  return new Promise((resolve, reject) => {
    const task = spawn(process.execPath, [entry, ...args], { env });
    const out = [];
    const error = [];
    task.stdout.on('data', chunk => out.push(chunk));
    task.stderr.on('data', chunk => error.push(chunk));
    task.once('error', reject);
    task.once('close', status => resolve({
      status, out: Buffer.concat(out).toString(), error: Buffer.concat(error).toString()
    }));
  });
}

test('不同进程竞争同一案件名，最多发布完整的一个档案', async () => {
  const directory = join(root, 'race');
  mkdirSync(directory);
  const inputs = populate(directory, normal, candidate);
  const alternative = join(directory, 'different.json');
  const destination = join(directory, 'result.lockproof');
  writeFileSync(alternative, JSON.stringify({ ...plan, maxPhaseDeltaNs: '7000000' }));
  const [first, ...common] = inputs;
  const results = await Promise.all([
    runInParallel(['compare', first, ...common, destination]),
    runInParallel(['compare', alternative, ...common, destination])
  ]);
  assert.deepEqual(results.map(row => row.status).sort(), [0, 1]);
  const winner = JSON.parse(results.find(row => row.status === 0).out);
  const error = JSON.parse(results.find(row => row.status === 1).error);
  assert.equal(error.error, 'archive-conflict');
  const stored = cli('verify', destination, winner.digest);
  assert.equal(stored.verified, true);
  assert.equal(stored.decision.verdict, winner.decision.verdict);
  assert.ok(!readdirSync(directory).some(name => name.endsWith('.tmp')));
});

test('正常命令拒绝快照外文件变动和错误构建，目录中无伪报告', () => {
  const directory = join(root, 'cli-error');
  mkdirSync(directory);
  const [config, ledger, elf, other, target] = populate(directory, normal, candidate);
  const dest = join(directory, 'broken.lockproof');
  const wrong = spawnSync(process.execPath, [entry, 'compare', config, ledger, target, other, elf, dest],
    { encoding: 'utf8' });
  assert.equal(wrong.status, 1);
  assert.equal(JSON.parse(wrong.stderr).error, 'build-mismatch');
  assert.ok(!readdirSync(directory).includes('broken.lockproof'));
  const usage = spawnSync(process.execPath, [entry, 'verify', dest], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
  assert.equal(JSON.parse(usage.stderr).error, 'usage');
  assert.equal(readFileSync(ledger).length, packet.length);
});
