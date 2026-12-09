import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeCapture, encodeCapture } from '../capture/frames.mjs';
import { alignCapture } from '../timing/registration.mjs';
import { TrialPlan } from '../trial/plan.mjs';
import { comparePair } from '../vault/paired-trial.mjs';
import { reviewWindow } from '../trial/window.mjs';
import { summarizeReport } from '../vault/summary.mjs';
import { compile, plan, sample } from '../fixtures/bench-fixture.mjs';

let dir;
let baseline;
let shifted;
let packet;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'trial-native-'));
  baseline = compile(dir, 0);
  shifted = compile(dir, 5);
  packet = sample(baseline).packet;
});

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function compare(candidate, options = {}, build = baseline, prior = packet) {
  return comparePair({ ...plan, ...options }, prior, baseline.bytes, candidate, build.bytes);
}

function alter(edit) {
  const { records } = sample(baseline);
  edit(records);
  return encodeCapture(baseline.image.buildId, plan.tickHz, records);
}

test('其余运行参数一致时，二线共用周期号互不覆盖', () => {
  const ordered = compare(packet);
  const flipped = compare(packet, { cycles: [...plan.cycles].reverse() });
  assert.equal(ordered.plan, flipped.plan);
  assert.deepEqual(ordered.decision, flipped.decision);
  assert.equal(ordered.decision.verdict, 'equivalent');
  assert.deepEqual(ordered.decision.cycles.map(({ lane, cycle }) => [lane, cycle]), [[1, 1], [2, 1]]);
  assert.deepEqual(ordered.lanes.map(row => row.verdicts.equivalent), [1, 1]);
  assert.equal(ordered.envelope.baseline.status, 'within-envelope');
  assert.equal(ordered.envelope.candidate.status, 'within-envelope');
});

test('跨源起点漂移由各自锚点消除，不错用另一侧的 64 位计数', () => {
  const internal = decodeCapture(packet);
  const result = alignCapture(internal, new TrialPlan(plan));
  const request = result.observed.find(row => row.type === 'request');
  const drive = result.observed.find(row => row.type === 'drive');
  assert.equal(drive.tick - request.tick, 13003n);
  assert.equal(drive.ns - request.ns, 3000000n);
  assert.deepEqual(request.anchors, [1, 17]);
  assert.deepEqual(drive.anchors, [2, 18]);
  assert.equal(result.clocks[1].unsynced.length, 0);
});

test('两边相同阶段的阈值边缘与首次分歧一致，绝对验收独立', () => {
  const target = sample(shifted).packet;
  const strict = compare(target, {}, shifted);
  const tolerance = compare(target, { maxPhaseDeltaNs: '5000000' }, shifted);
  assert.equal(strict.decision.verdict, 'different');
  assert.equal(strict.decision.cycles[0].firstDifference, 'drive');
  assert.equal(strict.decision.cycles[1].firstDifference, null);
  assert.equal(tolerance.decision.verdict, 'equivalent');
  assert.equal(tolerance.envelope.candidate.status, 'outside-envelope');
  assert.equal(tolerance.envelope.candidate.cycles[0].checks.stages[0].within, false);
  assert.equal(tolerance.lanes[0].maximumStageDeltaNs, '5000000');
  assert.deepEqual(tolerance.lanes[0].stageDeltaSource, {
    lane: 1, cycle: 1, phase: 'drive', baselineSeq: 5, candidateSeq: 5
  });
});

test('一线采集中出现丢失时二线仍可判定，丢失理由仍在原序号', () => {
  const result = compare(sample(baseline, 'loss').packet);
  assert.equal(result.decision.verdict, 'inconclusive');
  assert.equal(result.decision.cycles[0].verdict, 'inconclusive');
  assert.equal(result.decision.cycles[1].verdict, 'equivalent');
  assert.equal(result.candidate.losses[0].argument, 2);
  assert.deepEqual(result.decision.cycles[0].candidateIssues, [{ reason: 'source-loss', seq: 6 }]);
  const output = summarizeReport(result, 1);
  assert.equal(output.candidate.byIssue['source-loss'], 1);
  assert.equal(output.candidate.unresolved[0].source, 'firmware');
  assert.deepEqual(output.candidate.unresolved.map(row => row.seq), [6]);
  assert.equal(summarizeReport(result, 2).candidate.unresolved.length, 0);
});

test('校时不能外推，未匹配映像不可作为有效反馈', () => {
  const cut = compare(sample(baseline, 'unsynced').packet);
  const clocks = cut.candidate.clocks;
  assert.equal(clocks[0].unsynced.length, 0);
  assert.equal(clocks[1].unsynced.length, 6);
  assert.equal(cut.decision.verdict, 'inconclusive');
  assert.ok(cut.candidate.cycles[0].issues.some(x => x.reason === 'unbracketed'));
  assert.equal(cut.candidate.cycles[0].observations.find(row => row.type === 'drive').atNs, null);
  const drift = compare(sample(baseline, 'drift').packet);
  assert.equal(drift.candidate.clocks[0].invalidSpans[0].problem, 'drift-exceeded');
  assert.equal(drift.decision.cycles[0].firstDifference, null);
  assert.throws(() => compare(packet, {}, shifted), { code: 'build-mismatch' });
});

test('报告区分已取消、证据缺失与完成，取消不冒充正常结束', () => {
  const actual = sample(baseline, 'cancel').packet;
  const different = compare(actual);
  const twoCancellations = compare(actual, {}, baseline, actual);
  const row = different.decision.cycles[0];
  assert.equal(row.candidateState, 'cancelled');
  assert.equal(row.firstDifference, 'settle');
  assert.equal(different.envelope.candidate.cycles[0].status, 'insufficient-evidence');
  assert.equal(twoCancellations.decision.cycles[0].verdict, 'equivalent');
  assert.equal(twoCancellations.decision.cycles[0].comparison[1].state, 'not-observed');
});

test('地址解析正确但符号属于另一阶段时，不能作为本阶段资格', () => {
  const wrong = alter(rows => {
    const drive = rows.find(row => row.type === 'drive');
    const settle = rows.find(row => row.type === 'settle');
    drive.pc = settle.pc;
  });
  const result = compare(wrong);
  const first = result.candidate.cycles[0];
  assert.equal(first.state, 'uncertain');
  const drive = first.observations.find(row => row.type === 'drive');
  assert.equal(drive.image.state, 'resolved');
  assert.equal(drive.image.name, 'ls_settle');
  assert.equal(drive.attributionIssue, 'wrong-feedback-symbol');
  assert.equal(result.decision.cycles[1].verdict, 'equivalent');
});

test('相同轨迹差异为零时仍能独立发现采样密度不足', () => {
  const sparse = alter(rows => {
    const removal = rows.findIndex(row => row.type === 'level' && row.lane === 1);
    rows.splice(removal, 1);
  });
  const result = compare(sparse, { envelope: { ...plan.envelope, sampleGapNs: '10000000' } }, baseline, sparse);
  assert.equal(result.decision.verdict, 'equivalent');
  const one = result.envelope.candidate.cycles[0];
  assert.equal(one.status, 'insufficient-evidence');
  assert.equal(one.checks.settle.within, true);
  assert.equal(one.checks.sampleCoverage.gaps[0].gapNs, '12000000');
  assert.equal(result.envelope.candidate.cycles[1].status, 'within-envelope');
});

test('阶段时间相同、实测水位偏移时，第一处差异定位到稳定读数', () => {
  const differing = alter(rows => {
    const measured = rows.filter(row => row.type === 'level' && row.lane === 1);
    measured[1].argument -= 10;
  });
  const result = compare(differing);
  const row = result.decision.cycles[0];
  assert.equal(row.firstDifference, 'level-at-settle');
  const discrepancy = row.comparison.find(item => item.state === 'diverged');
  assert.equal(discrepancy.baselineMm, 177);
  assert.equal(discrepancy.candidateMm, 167);
  assert.equal(result.envelope.candidate.cycles[0].checks.settle.within, false);
  assert.equal(result.lanes[0].maximumLevelDeltaMm, 10);
});

test('同一试验线同时开放的不同周期都必须标记证据冲突', () => {
  const copy = alter(rows => {
    const right = rows.filter(row => row.lane === 2);
    for (const row of right) {
      row.lane = 1;
      row.cycle = 2;
      row.tick -= 20n;
    }
    const shifted = rows.slice(0, 2).concat(rows.slice(2, -2).sort((a, b) => {
      const localA = a.tick - (a.source === 'sensor' ? 9007199254742000n : 9007199254755000n);
      const localB = b.tick - (b.source === 'sensor' ? 9007199254742000n : 9007199254755000n);
      return Number(localA - localB);
    }), rows.slice(-2));
    rows.splice(0, rows.length, ...shifted);
  });
  const contract = [
    plan.cycles[0], { ...plan.cycles[1], lane: 1, cycle: 2 }
  ];
  const result = compare(copy, { cycles: contract });
  assert.ok(result.candidate.cycles.every(row => row.issues.some(issue => issue.reason === 'same-lane-overlap')));
  assert.equal(result.decision.verdict, 'inconclusive');
});

test('限定窗口可从同一次观察追到具体不同的阶段，未校时观测保持独立', () => {
  const delayed = compare(sample(shifted).packet, {}, shifted);
  const window = reviewWindow(delayed, 1, 1, 0n, 8500000n, 2000000n);
  assert.deepEqual(window.chronology.filter(row => row.type === 'drive').map(row => row.relativeNs),
    ['3000000', '8000000']);
  assert.equal(window.milestones[1].withinTolerance, false);
  assert.equal(window.milestones[2].withinTolerance, null);
  assert.ok(window.baseline.anchors.some(anchor => anchor.source === 'firmware'));
  assert.throws(() => reviewWindow(delayed, 7, 1, 0n, 1n, 0n), { code: 'record-not-found' });
  assert.throws(() => reviewWindow(delayed, 1, 1, 1n, 0n, 0n), { code: 'invalid-window' });
  const partial = compare(sample(baseline, 'unsynced').packet);
  const snapshot = reviewWindow(partial, 1, 1, 0n, 10000000n, 0n);
  assert.equal(snapshot.candidate.unknown.length, 3);
  assert.equal(snapshot.milestones[1].withinTolerance, null);
});

test('多个丢失点仍各自可追，周期引用最早的可确认丢失点', () => {
  const missed = alter(rows => {
    const first = rows.findIndex(row => row.type === 'settle');
    const template = rows[first];
    rows.splice(first, 0,
      { ...template, type: 'loss', lane: 0, cycle: 0, pc: 0n, argument: 2, tick: template.tick - 3n },
      { ...template, type: 'loss', lane: 0, cycle: 0, pc: 0n, argument: 4, tick: template.tick - 2n });
  });
  const report = compare(missed);
  const records = report.candidate.losses;
  assert.deepEqual(records.map(row => [row.seq, row.argument]), [[7, 2], [8, 4]]);
  assert.deepEqual(report.candidate.cycles[0].issues, [{ reason: 'source-loss', seq: 7 }]);
  assert.equal(report.candidate.cycles[1].state, 'complete');
  assert.equal(summarizeReport(report).candidate.byIssue['source-loss'], 1);
});

test('相邻校时段按生效范围识别，不用正常段掩盖异常后段', () => {
  const candidate = alter(rows => {
    const second = rows.findIndex(row => row.lane === 2);
    const firstClock = rows[0];
    const secondClock = rows[1];
    rows.splice(second, 0,
      { ...firstClock, tick: firstClock.tick + 33n, reference: 1033000000n },
      { ...secondClock, tick: secondClock.tick + 33n, reference: 1033000000n });
    rows.at(-1).reference = 1082000000n;
  });
  const report = compare(candidate);
  assert.deepEqual(report.decision.cycles.map(row => row.verdict), ['equivalent', 'inconclusive']);
  assert.deepEqual(report.candidate.clocks[1].invalidSpans.map(row => row.problem), ['drift-exceeded']);
  const drive = report.candidate.cycles[0].observations.find(row => row.type === 'drive');
  assert.equal(drive.atNs, '1008000000');
  assert.equal(drive.anchors.length, 2);
  assert.ok(report.candidate.cycles[1].issues.some(issue => issue.reason === 'drift-exceeded'));
});

test('计划拒绝重复周期、跨阶段重用符号与不可能的绝对期限', () => {
  const repeated = { ...plan, cycles: [plan.cycles[0], plan.cycles[0]] };
  assert.throws(() => new TrialPlan(repeated), /只可出现一次/);
  const symbols = { ...plan, feedback: { ...plan.feedback, drive: ['ls_settle'] } };
  assert.throws(() => new TrialPlan(symbols), /重复/);
  const limits = { ...plan, envelope: { ...plan.envelope, sampleGapNs: '50000000' } };
  assert.throws(() => new TrialPlan(limits), /采样间隔/);
});