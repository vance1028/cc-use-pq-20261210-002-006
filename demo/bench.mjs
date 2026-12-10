import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli, compile, plan, populate, sample } from '../fixtures/bench-fixture.mjs';
import { encodeCapture } from '../capture/frames.mjs';

const directory = mkdtempSync(join(tmpdir(), 'lockscope-'));
try {
  const stable = compile(directory, 0);
  const shifted = compile(directory, 5);
  assert.notEqual(stable.image.buildId, shifted.image.buildId);
  console.log(JSON.stringify({
    elf: stable.image.machine,
    baselineBuild: stable.image.buildId,
    candidateBuild: shifted.image.buildId
  }));

  const text = join(directory, 'raw.txt');
  const binary = join(directory, 'normalized.ltx');
  writeFileSync(text, sample(stable).observed);
  assert.equal(cli('record', text, stable.file, '1000', binary).unresolved, 0);
  const sets = [
    { name: 'same', elf: stable, mode: 'normal', verdict: 'equivalent', first: null },
    { name: 'late', elf: shifted, mode: 'normal', verdict: 'different', first: 'drive' },
    { name: 'loss', elf: stable, mode: 'loss', verdict: 'inconclusive', first: null }
  ];
  for (const row of sets) {
    const inputs = populate(directory, stable, row.elf, row.mode);
    const output = join(directory, row.name + '.lockproof');
    const current = cli('compare', ...inputs, output);
    assert.equal(current.state, 'created');
    assert.equal(current.decision.verdict, row.verdict);
    assert.equal(current.decision.cycles[0].firstDifference, row.first);
    assert.equal(current.decision.cycles[1].verdict, 'equivalent');
    assert.equal(cli('compare', ...inputs, output).state, 'duplicate');
    const verified = cli('verify', output, current.digest);
    assert.deepEqual(verified.decision, current.decision);
    assert.equal(cli('summary', output, current.digest, '2').lanes[0].verdicts.equivalent, 1);
    assert.equal(verified.verified, true);
    assert.equal(cli('manifest', output, current.digest).candidate.build, row.elf.image.buildId);
    const window = cli('window', output, current.digest, '1', '1', '0', '22000000', '2000000');
    const drive = window.milestones.find(marker => marker.stage === 'drive');
    const where = cli('explain', output, current.digest, 'candidate', String(drive.candidate[0]));
    assert.equal(where.record.image.name, 'ls_drive');
    const envelope = current.envelope.candidate.status;
    if (row.name === 'late') assert.equal(envelope, 'outside-envelope');
    if (row.name === 'loss') assert.equal(envelope, 'insufficient-evidence');
    if (row.name === 'same') assert.equal(envelope, 'within-envelope');
    console.log(JSON.stringify({
      run: row.name, digest: verified.digest, verdict: row.verdict,
      firstDifference: row.first, envelope, drive, verified: true,
      losses: current.decision.cycles[0].candidateIssues,
      evidence: { pc: where.record.image.pc, symbol: where.record.image.name, anchors: where.record.anchors }
    }));
  }

  // 校时误差范围工况：settle 反馈落在 17ms 与 23ms 两个水位读数之间，
  // ±1.5ms/时钟 的偏差足以让“稳定前最近读数”在 seq6 与 seq8 之间切换。
  const craftPacket = edit => {
    const { records } = sample(stable);
    edit(records);
    return encodeCapture(stable.image.buildId, plan.tickHz, records);
  };
  const nearTwoReadings = records => {
    records.find(item => item.type === 'drive' && item.lane === 1).tick += 2n;
    records.find(item => item.type === 'settle' && item.lane === 1).tick += 1n;
  };
  const uncertaintyPlan = {
    ...plan,
    clockErrorNs: '1500000',
    envelope: { ...plan.envelope, driveNs: '10000000' }
  };
  const uncertaintyPlanFile = join(directory, 'uncertain-plan.json');
  const uncertaintyBase = join(directory, 'uncertain-base.ltx');
  const uncertaintyCandidate = join(directory, 'uncertain-candidate.ltx');
  const uncertaintyOutput = join(directory, 'uncertain.lockproof');
  writeFileSync(uncertaintyPlanFile, JSON.stringify(uncertaintyPlan));
  writeFileSync(uncertaintyBase, craftPacket(nearTwoReadings));
  writeFileSync(uncertaintyCandidate, craftPacket(records => {
    nearTwoReadings(records);
    records.filter(item => item.type === 'level' && item.lane === 1)[1].argument = 170;
  }));
  const uncertain = cli('compare', uncertaintyPlanFile, uncertaintyBase, stable.file,
    uncertaintyCandidate, stable.file, uncertaintyOutput);
  assert.equal(uncertain.state, 'created');
  assert.equal(uncertain.decision.verdict, 'inconclusive');
  const uncertainCycle = uncertain.decision.cycles[0];
  assert.equal(uncertainCycle.firstDifference, null);
  assert.equal(uncertainCycle.ambiguities[0].stage, 'level-at-settle');
  assert.equal(uncertainCycle.ambiguities[0].reason, 'level-order-ambiguous');
  assert.deepEqual(
    uncertainCycle.comparison.find(row => row.stage === 'level-at-settle').baselineCandidates
      .map(row => row.seq), [6, 8]);
  assert.equal(uncertain.envelope.baseline.cycles[0].status, 'within-envelope');
  assert.equal(uncertain.envelope.candidate.cycles[0].status, 'insufficient-evidence');
  const uncertainVerified = cli('verify', uncertaintyOutput, uncertain.digest);
  assert.deepEqual(uncertainVerified.decision, uncertain.decision);
  const uncertainWindow = cli('window', uncertaintyOutput, uncertain.digest, '1', '1', '0', '30000000', '0');
  assert.deepEqual(uncertainWindow.candidate.timing.sampleSelection.candidateSeqs, [6, 8]);
  const uncertainExplain = cli('explain', uncertaintyOutput, uncertain.digest, 'candidate', '8');
  assert.ok(uncertainExplain.ambiguityEvidence.some(item => item.stage === 'level-at-settle'));
  console.log(JSON.stringify({
    run: 'uncertain', digest: uncertain.digest, verdict: uncertain.decision.verdict,
    firstDifference: uncertainCycle.firstDifference,
    ambiguity: uncertainCycle.ambiguities[0].stage,
    relatedObservations: uncertainCycle.ambiguities[0].observations.length,
    envelope: {
      baselineLane1: uncertain.envelope.baseline.cycles[0].status,
      candidateLane1: uncertain.envelope.candidate.cycles[0].status
    },
    verified: true
  }));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
