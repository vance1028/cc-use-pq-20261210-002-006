import { difference } from '../contracts.mjs';

const markers = ['drive', 'settle', 'finish'];

function at(cycle, seq) {
  return cycle.observations.find(row => row.seq === seq);
}

function link(row) {
  return row ? { seq: row.seq, atNs: row.atNs, anchors: row.anchors, image: row.image } : null;
}

function latency(cycle, stage) {
  const item = at(cycle, cycle.stages[stage]);
  if (!item) return null;
  const request = at(cycle, cycle.request);
  return BigInt(item.atNs) - BigInt(request.atNs);
}

function compareStage(plan, left, right, stage) {
  const baseline = latency(left, stage);
  const candidate = latency(right, stage);
  let state = 'matched';
  if (baseline === null || candidate === null) {
    state = baseline === candidate ? 'not-observed' : 'diverged';
  } else if (difference(baseline, candidate) > plan.maxPhaseDelta) {
    state = 'diverged';
  }
  return {
    stage,
    state,
    baselineDelayNs: baseline?.toString() ?? null,
    candidateDelayNs: candidate?.toString() ?? null,
    baselineEvidence: link(at(left, left.stages[stage])),
    candidateEvidence: link(at(right, right.stages[stage]))
  };
}

function compareSample(plan, left, right) {
  const a = at(left, left.sample);
  const b = at(right, right.sample);
  const state = !a || !b ? (a === b ? 'not-observed' : 'diverged')
    : difference(a.argument, b.argument) > plan.maxLevelDelta ? 'diverged' : 'matched';
  return {
    stage: 'level-at-settle',
    state,
    baselineMm: a?.argument ?? null,
    candidateMm: b?.argument ?? null,
    baselineEvidence: link(a),
    candidateEvidence: link(b)
  };
}

export function compareCycle(plan, baseline, candidate) {
  const result = {
    lane: baseline.lane, cycle: baseline.cycle, direction: baseline.direction,
    baselineState: baseline.state, candidateState: candidate.state
  };
  if (baseline.state === 'uncertain' || candidate.state === 'uncertain') {
    return {
      ...result, verdict: 'inconclusive', firstDifference: null, comparison: [],
      baselineIssues: baseline.issues, candidateIssues: candidate.issues
    };
  }
  const stages = markers.map(stage => compareStage(plan, baseline, candidate, stage));
  stages.splice(2, 0, compareSample(plan, baseline, candidate));
  if (baseline.state !== candidate.state) {
    stages.push({
      stage: 'completion', state: 'diverged',
      baselineEvidence: link(at(baseline, baseline.stages.finish)),
      candidateEvidence: link(at(candidate, candidate.stages.finish))
    });
  }
  const firstDifference = stages.find(row => row.state === 'diverged')?.stage ?? null;
  return {
    ...result, verdict: firstDifference ? 'different' : 'equivalent',
    firstDifference, comparison: stages, baselineIssues: [], candidateIssues: []
  };
}

export function compareTrials(plan, left, right) {
  const cycles = left.cycles.map((item, index) => compareCycle(plan, item, right.cycles[index]));
  const counts = { equivalent: 0, different: 0, inconclusive: 0 };
  for (const row of cycles) counts[row.verdict] += 1;
  return {
    verdict: left.unmanaged.length || right.unmanaged.length || counts.inconclusive ? 'inconclusive'
      : counts.different ? 'different' : 'equivalent',
    counts,
    unmanaged: { baseline: left.unmanaged.length, candidate: right.unmanaged.length },
    cycles
  };
}
