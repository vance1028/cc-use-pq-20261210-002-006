import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli, compile, populate, sample } from '../fixtures/bench-fixture.mjs';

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
} finally {
  rmSync(directory, { recursive: true, force: true });
}
