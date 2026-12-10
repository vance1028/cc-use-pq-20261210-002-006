import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeCapture } from '../capture/frames.mjs';
import { TrialPlan } from '../trial/plan.mjs';
import { comparePair } from '../vault/paired-trial.mjs';
import { produceProof, replayProof } from '../vault/proof.mjs';
import { reviewWindow } from '../trial/window.mjs';
import { cli, compile, plan, sample } from '../fixtures/bench-fixture.mjs';
import {
  classifyPhaseDelta,
  pairUncertaintyNs,
  planLevelSelection,
  robustOrder
} from '../timing/ordering.mjs';

let dir;
let baseline;
let shifted;
let packet;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'uncertainty-native-'));
  baseline = compile(dir, 0);
  shifted = compile(dir, 5);
  packet = sample(baseline).packet;
});

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function craft(edit) {
  const { records } = sample(baseline);
  edit(records);
  return encodeCapture(baseline.image.buildId, plan.tickHz, records);
}

function compareWith(overrides = {}, baselineCapture = packet, candidateCapture = packet) {
  return comparePair({ ...plan, ...overrides }, baselineCapture, baseline.bytes,
    candidateCapture, baseline.bytes);
}

// 把 lane1 的 drive 后移到本地 10ms（请求在 5ms，间隔充足），
// settle 后移到 20ms，恰好落在 17ms 与 23ms 两个水位读数之间（各差 3ms）。
function nearTwoReadings(records) {
  const drive = records.find(row => row.type === 'drive' && row.lane === 1);
  const settle = records.find(row => row.type === 'settle' && row.lane === 1);
  drive.tick += 2n;
  settle.tick += 1n;
}

function candidateWithChangedReading(records) {
  nearTwoReadings(records);
  const near = records.filter(row => row.type === 'level' && row.lane === 1)[1];
  near.argument = 170; // 中心所选 177 -> 170，与基准差 7mm（容差 5）
}

const headlinePlan = {
  ...plan,
  clockErrorNs: '1500000',
  envelope: { ...plan.envelope, driveNs: '10000000' }
};

test('没有误差声明的既有精确档案保持中心点判定与零区间', () => {
  const report = compareWith({});
  assert.equal(report.clockErrorNs, '0');
  const cycle = report.decision.cycles[0];
  assert.equal(cycle.verdict, 'equivalent');
  assert.equal(cycle.firstDifference, null);
  assert.equal(cycle.timing.baseline.sampleSelection.ambiguous, false);
  assert.deepEqual(cycle.timing.baseline.sampleSelection.candidateSeqs, [6]);
  const drive = report.baseline.cycles[0].observations.find(row => row.seq === 5);
  assert.equal(drive.uncertaintyNs, '0');
  assert.equal(drive.loNs, drive.atNs);
  assert.equal(drive.hiNs, drive.atNs);
  const levelRow = cycle.comparison.find(row => row.stage === 'level-at-settle');
  assert.equal(levelRow.state, 'matched');
  assert.deepEqual(levelRow.baselineCandidates.map(item => item.seq), [6]);
});

test('误差很小且间隔充足时，相同轨迹仍肯定等价，区间不制造伪歧义', () => {
  const report = compareWith({ clockErrorNs: '500000' });
  assert.equal(report.decision.verdict, 'equivalent');
  const cycle = report.decision.cycles[0];
  assert.equal(cycle.verdict, 'equivalent');
  assert.deepEqual(cycle.timing.baseline.sampleSelection.candidateSeqs, [6]);
  assert.equal(cycle.ambiguities.length, 0);
  const drive = cycle.comparison.find(row => row.stage === 'drive');
  assert.equal(drive.state, 'matched');
  assert.equal(drive.toleranceUnderError, 'matched');
});

test('小误差不掩盖真实构建差异：首处分歧仍定位 drive，绝对超期稳健成立', () => {
  const shiftedPacket = sample(shifted).packet;
  const report = comparePair(
    { ...plan, clockErrorNs: '100000' },
    packet, baseline.bytes, shiftedPacket, shifted.bytes);
  const cycle = report.decision.cycles[0];
  assert.equal(report.decision.verdict, 'different');
  assert.equal(cycle.verdict, 'different');
  assert.equal(cycle.firstDifference, 'drive');
  const drive = cycle.comparison.find(row => row.stage === 'drive');
  assert.equal(drive.state, 'diverged');
  assert.equal(drive.toleranceUnderError, 'diverged');
  const envelopeCycle = report.envelope.candidate.cycles[0];
  assert.equal(envelopeCycle.status, 'outside-envelope');
  assert.equal(envelopeCycle.checks.stages[0].state, 'over');
  assert.equal(envelopeCycle.checks.stages[0].worstCaseNs, '8200000');
});

test('中心时点会误定位首处分歧的场景：误差范围内两种读数选择改变结果时判不可肯定', () => {
  const exactA = craft(nearTwoReadings);
  const exactB = craft(candidateWithChangedReading);
  const exact = compareWith({ clockErrorNs: '0' }, exactA, exactB);
  const exactCycle = exact.decision.cycles[0];
  assert.equal(exactCycle.verdict, 'different');
  assert.equal(exactCycle.firstDifference, 'level-at-settle');
  const exactLevel = exactCycle.comparison.find(row => row.stage === 'level-at-settle');
  assert.equal(exactLevel.state, 'diverged');
  assert.equal(exactLevel.baselineMm, 177);
  assert.equal(exactLevel.candidateMm, 170);

  const report = compareWith(headlinePlan, exactA, exactB);
  assert.equal(report.clockErrorNs, '1500000');
  assert.equal(report.decision.verdict, 'inconclusive');
  const cycle = report.decision.cycles[0];
  assert.equal(cycle.verdict, 'inconclusive');
  assert.equal(cycle.firstDifference, null);

  const level = cycle.comparison.find(row => row.stage === 'level-at-settle');
  assert.equal(level.state, 'ambiguous');
  assert.deepEqual(level.possibleStates, ['matched', 'diverged']);
  assert.deepEqual(level.deltaRangeMm, [0, 10]);
  assert.deepEqual(level.baselineCandidates.map(item => [item.seq, item.argumentMm]),
    [[6, 177], [8, 180]]);
  assert.deepEqual(level.candidateCandidates.map(item => [item.seq, item.argumentMm]),
    [[6, 170], [8, 180]]);

  assert.equal(cycle.timing.baseline.sampleSelection.combinedUncertaintyNs, '3000000');
  assert.deepEqual(cycle.timing.baseline.sampleSelection.candidateSeqs, [6, 8]);
  assert.equal(cycle.timing.baseline.sampleSelection.ambiguous, true);

  assert.equal(cycle.ambiguities.length, 1);
  const ambiguity = cycle.ambiguities[0];
  assert.equal(ambiguity.stage, 'level-at-settle');
  assert.equal(ambiguity.reason, 'level-order-ambiguous');
  assert.equal(ambiguity.blocking, true);
  const refs = ambiguity.observations.map(item => `${item.side}:${item.seq}:${item.type}`);
  for (const expected of [
    'baseline:7:settle', 'candidate:7:settle',
    'baseline:6:level', 'baseline:8:level',
    'candidate:6:level', 'candidate:8:level'
  ]) {
    assert.ok(refs.includes(expected), `缺少相关观测 ${expected}：${refs.join(',')}`);
  }
  assert.ok(report.decision.ambiguities.some(item =>
    item.lane === 1 && item.cycle === 1 && item.stage === 'level-at-settle'));

  // 更早的执行阶段在所有解释下都一致，不被水位歧义拖入首分歧。
  for (const stage of ['drive', 'settle', 'finish']) {
    assert.equal(cycle.comparison.find(row => row.stage === stage).state, 'matched');
  }

  const lane = report.lanes.find(row => row.lane === 1);
  assert.equal(lane.verdicts.inconclusive, 1);
  assert.equal(lane.unresolved[0].ambiguities[0].stage, 'level-at-settle');
  assert.ok(lane.timingAmbiguities.some(item => item.stage === 'level-at-settle'));

  const window = reviewWindow(report, 1, 1, 0n, 30_000_000n, 0n);
  assert.deepEqual(window.baseline.timing.sampleSelection.candidateSeqs, [6, 8]);
  const settleEvent = window.baseline.events.find(row => row.seq === 7);
  assert.equal(settleEvent.uncertaintyNs, '1500000');
  // 相对 request（sensor 时钟）的延迟区间跨源合成两侧误差：15ms ± 3ms。
  assert.equal(settleEvent.relativeNs, '15000000');
  assert.equal(settleEvent.relativeLoNs, '12000000');
  assert.equal(settleEvent.relativeHiNs, '18000000');
  // 同源水位样本与 request 共享偏差，相对区间退化为中心时刻。
  const level6 = window.baseline.events.find(row => row.seq === 6);
  assert.equal(level6.relativeLoNs, level6.relativeNs);
  assert.equal(level6.relativeHiNs, level6.relativeNs);
});

test('误差缩小到不足以翻转两个读数次序时，仍能定位到稳定读数差异', () => {
  const a = craft(nearTwoReadings);
  const b = craft(candidateWithChangedReading);
  const report = compareWith({ clockErrorNs: '500000' }, a, b);
  const cycle = report.decision.cycles[0];
  assert.equal(cycle.verdict, 'different');
  assert.equal(cycle.firstDifference, 'level-at-settle');
  const level = cycle.comparison.find(row => row.stage === 'level-at-settle');
  assert.equal(level.state, 'diverged');
  assert.deepEqual(cycle.timing.candidate.sampleSelection.candidateSeqs, [6]);
});

test('同一时钟的关联观测共享偏差，不被各自解释成冲突时刻', () => {
  const sensorA = { seq: 1, source: 'sensor', type: 'level', atNs: '1000000000', uncertaintyNs: '9000000' };
  const sensorB = { seq: 2, source: 'sensor', type: 'level', atNs: '1000001000', uncertaintyNs: '9000000' };
  const firmware = { seq: 9, source: 'firmware', type: 'settle', atNs: '1000001500', uncertaintyNs: '9000000' };
  assert.equal(pairUncertaintyNs(sensorA, sensorB), 0n);
  assert.equal(robustOrder(sensorA, sensorB), 'before');
  assert.equal(robustOrder(sensorA, firmware), 'ambiguous');
  assert.equal(robustOrder({ ...sensorA, atNs: '0', uncertaintyNs: '100' },
    { ...firmware, atNs: '10000000', uncertaintyNs: '100' }), 'before');

  const selection = planLevelSelection([
    { seq: 4, source: 'sensor', type: 'level', atNs: '1007000000', uncertaintyNs: '1500000' },
    { seq: 6, source: 'sensor', type: 'level', atNs: '1017000000', uncertaintyNs: '1500000' },
    { seq: 8, source: 'sensor', type: 'level', atNs: '1023000000', uncertaintyNs: '1500000' }
  ], { seq: 7, source: 'firmware', type: 'settle', atNs: '1020000000', uncertaintyNs: '1500000' });
  assert.deepEqual(selection.candidateSeqs, [6, 8]);
  assert.equal(classifyPhaseDelta(0n, 4_000_000n, 2_000_000n), 'ambiguous');
  assert.equal(classifyPhaseDelta(5_000_000n, 2_000_000n, 2_000_000n), 'diverged');
  assert.equal(classifyPhaseDelta(1_000_000n, 0n, 2_000_000n), 'matched');
});

test('请求与反馈间隔在误差下不可确认时，列出 drive 顺序歧义及相关观测', () => {
  const report = compareWith({ clockErrorNs: '3000000' });
  const cycle = report.decision.cycles[0];
  assert.equal(cycle.verdict, 'inconclusive');
  const driveAmbiguity = cycle.ambiguities.find(item => item.stage === 'drive');
  assert.ok(driveAmbiguity, `歧义列表：${cycle.ambiguities.map(a => a.stage).join(',')}`);
  assert.equal(driveAmbiguity.reason, 'milestone-order-ambiguous');
  assert.deepEqual(driveAmbiguity.orderSides.sort(), ['baseline', 'candidate']);
  const refs = driveAmbiguity.observations.map(item => `${item.side}:${item.seq}`);
  assert.ok(refs.includes('baseline:3') && refs.includes('baseline:5'));
  assert.ok(refs.includes('candidate:3') && refs.includes('candidate:5'));
  const driveRow = cycle.comparison.find(row => row.stage === 'drive');
  assert.equal(driveRow.state, 'ambiguous');
  // 中心延迟 3ms，request(sensor) 与 drive(firmware) 各有 3ms 上界，
  // 延迟区间半宽 6ms，最好情况 -3ms：严格先后无法确认。
  assert.equal(driveRow.orderAmbiguity.milestone.centerDelayNs, '3000000');
  assert.equal(driveRow.orderAmbiguity.milestone.uncertaintyNs, '6000000');
  assert.equal(driveRow.orderAmbiguity.milestone.bestCaseNs, '-3000000');
});

test('绝对期限按最坏误差独立核对：跨期限为证据不足，确定超期仍为 outside', () => {
  // finish 本地 26ms -> 31ms：相对 5ms 请求中心延迟 26ms，期限 27ms，余量 1ms；
  // E=1ms 时延迟区间 [24,28]，误差足以使该次运行可能超预算。
  const marginal = craft(records => {
    const finish = records.find(row => row.type === 'finish' && row.lane === 1);
    finish.tick += 5n;
  });
  const report = compareWith({ clockErrorNs: '1000000' }, marginal, marginal);
  const cycle = report.envelope.candidate.cycles[0];
  assert.equal(cycle.status, 'insufficient-evidence');
  const finish = cycle.checks.stages.find(item => item.phase === 'finish');
  assert.equal(finish.state, 'uncertain');
  assert.equal(finish.within, false);
  assert.equal(finish.actualNs, '26000000');
  assert.equal(finish.bestCaseNs, '24000000');
  assert.equal(finish.worstCaseNs, '28000000');
  assert.ok(cycle.timingUncertainties.some(item =>
    item.kind === 'deadline-near-error' && item.phase === 'finish' && item.seq === 9));
  // 双方采用相同观测仍可互相比较为等价，但相似不能替代该次运行的期限验收。
  assert.equal(report.decision.verdict, 'equivalent');
  assert.equal(report.decision.cycles[0].verdict, 'equivalent');

  const over = craft(records => {
    const finish = records.find(row => row.type === 'finish' && row.lane === 1);
    finish.tick += 8n; // 中心延迟 29ms > 27ms
  });
  const overReport = compareWith({ clockErrorNs: '0' }, over, over);
  const overCycle = overReport.envelope.candidate.cycles[0];
  assert.equal(overCycle.status, 'outside-envelope');
  const overFinish = overCycle.checks.stages.find(item => item.phase === 'finish');
  assert.equal(overFinish.state, 'over');
  assert.equal(overFinish.within, false);

  // 误差小到最坏情况仍在所有期限内时，确认 within-envelope。
  const passed = compareWith({ clockErrorNs: '500000' });
  assert.equal(passed.envelope.candidate.status, 'within-envelope');
  assert.equal(passed.envelope.baseline.status, 'within-envelope');
});

test('稳定水位验收随候选读数变化时单独保守判定，两侧信封结论各自独立', () => {
  const a = craft(nearTwoReadings);
  const b = craft(candidateWithChangedReading);
  const report = compareWith(headlinePlan, a, b);
  const baselineCycle = report.envelope.baseline.cycles[0];
  const candidateCycle = report.envelope.candidate.cycles[0];
  assert.equal(baselineCycle.status, 'within-envelope');
  assert.equal(baselineCycle.checks.settle.state, 'within');
  assert.equal(candidateCycle.status, 'insufficient-evidence');
  const settle = candidateCycle.checks.settle;
  assert.equal(settle.state, 'ambiguous');
  assert.equal(settle.within, false);
  assert.deepEqual(settle.candidates.map(item => [item.seq, item.within]),
    [[6, false], [8, true]]);
  assert.ok(candidateCycle.timingUncertainties.some(item =>
    item.kind === 'settle-sample-order-ambiguous'));
  // 汇总状态按周期独立计算：lane1 基线确认通过、候选不可确认；
  // lane2 的标准几何在同一误差下也落在自身的读数歧义带，结论各自保留。
  assert.equal(report.envelope.candidate.status, 'insufficient-evidence');
  const baselineLane2 = report.envelope.baseline.cycles[1];
  assert.equal(baselineLane2.status, 'insufficient-evidence');
  assert.equal(baselineLane2.checks.settle.state, 'ambiguous');
  assert.equal(report.envelope.baseline.cycles[0].status, 'within-envelope');
});

test('误差声明支持同义字段、归一快照并拒绝非法值与未知字段', () => {
  const canonical = new TrialPlan({ ...plan, clockErrorNs: '1500000' });
  assert.equal(canonical.clockErrorNs, 1500000n);
  assert.equal(canonical.snapshot().clockErrorNs, '1500000');
  const alias = new TrialPlan({ ...plan, maxClockErrorNs: '2000000' });
  assert.equal(alias.clockErrorNs, 2000000n);
  assert.equal(alias.snapshot().clockErrorNs, '2000000');
  assert.ok(!Object.hasOwn(alias.snapshot(), 'maxClockErrorNs'));
  assert.equal(new TrialPlan(plan).clockErrorNs, 0n);
  assert.throws(() => new TrialPlan({ ...plan, clockErrorNs: 'abc' }), /十进制/);
  assert.throws(() => new TrialPlan({ ...plan, clockErrorNs: '-1' }), /十进制/);
  assert.throws(() => new TrialPlan({ ...plan, unexpectedField: 1 }), /字段不匹配/);
});

test('含误差声明的档案封存后可重放，CLI compare/verify/summary/window/explain 贯通', () => {
  const a = craft(nearTwoReadings);
  const b = craft(candidateWithChangedReading);
  const produced = produceProof(headlinePlan, a, baseline.bytes, b, baseline.bytes);
  const replayed = replayProof(produced.bytes, produced.digest);
  assert.deepEqual(replayed.report, produced.report);
  assert.equal(replayed.report.decision.cycles[0].verdict, 'inconclusive');

  const directory = mkdtempSync(join(tmpdir(), 'uncertain-cli-'));
  try {
    const planFile = join(directory, 'plan.json');
    const aFile = join(directory, 'a.ltx');
    const bFile = join(directory, 'b.ltx');
    const out = join(directory, 'case.lockproof');
    writeFileSync(planFile, JSON.stringify(headlinePlan));
    writeFileSync(aFile, a);
    writeFileSync(bFile, b);
    const current = cli('compare', planFile, aFile, baseline.file, bFile, baseline.file, out);
    assert.equal(current.state, 'created');
    assert.equal(current.decision.cycles[0].verdict, 'inconclusive');
    assert.equal(current.decision.cycles[0].ambiguities[0].stage, 'level-at-settle');
    const verified = cli('verify', out, current.digest);
    assert.equal(verified.verified, true);
    assert.equal(verified.decision.cycles[0].verdict, 'inconclusive');
    const summary = cli('summary', out, current.digest, '1');
    assert.ok(summary.lanes[0].timingAmbiguities.some(item =>
      item.stage === 'level-at-settle' && item.reason === 'level-order-ambiguous'));
    const window = cli('window', out, current.digest, '1', '1', '0', '30000000', '0');
    assert.deepEqual(window.candidate.timing.sampleSelection.candidateSeqs, [6, 8]);
    const explained = cli('explain', out, current.digest, 'candidate', '8');
    assert.equal(explained.scope, 'cycle');
    assert.ok(explained.ambiguityEvidence.some(item => item.stage === 'level-at-settle'));
    const explainedSettle = cli('explain', out, current.digest, 'baseline', '7');
    assert.ok(explainedSettle.ambiguityEvidence.some(item => item.stage === 'level-at-settle'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
