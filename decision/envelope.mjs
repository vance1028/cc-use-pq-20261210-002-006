import { difference } from '../contracts.mjs';

const phaseNames = ['drive', 'settle', 'finish'];

function stageIndex(cycle) {
  return new Map(cycle.observations.map(item => [item.seq, item]));
}

function point(row) {
  return row ? { seq: row.seq, atNs: row.atNs, reading: row.argument, image: row.image } : null;
}

function stageChecks(cycle, rules, events) {
  const request = events.get(cycle.request);
  if (!request?.atNs) return [];
  const start = BigInt(request.atNs);
  const markers = [];
  for (const phase of phaseNames) {
    const obs = events.get(cycle.stages[phase]);
    if (obs?.atNs != null) {
      const actual = BigInt(obs.atNs) - start;
      const max = rules[phase];
      markers.push({
        phase,
        actualNs: actual.toString(),
        limitNs: max.toString(),
        within: actual <= max,
        evidence: point(obs)
      });
    }
  }
  return markers;
}

function modelSettle(spec, rules, events) {
  const at = events.get(spec.sample);
  if (!at?.atNs) return null;
  const deviation = difference(at.argument, spec.setpointMm);
  return {
    targetMm: spec.setpointMm,
    deviationMm: deviation,
    limitMm: rules.settleError,
    within: deviation <= rules.settleError,
    evidence: point(at)
  };
}

function panelCoverage(cycle, rules) {
  const states = [];
  const release = cycle.observations.find(row => row.seq === cycle.stages.finish)?.atNs;
  const started = cycle.observations.find(row => row.seq === cycle.request)?.atNs;
  if (release == null || started == null) return states;
  const values = cycle.observations.filter(row => row.type === 'level' && row.atNs !== null);
  const end = BigInt(release);
  let previous = BigInt(started);
  for (const row of values) {
    const now = BigInt(row.atNs);
    const gap = now - previous;
    if (gap > rules.sampleGap) {
      states.push({ throughNs: String(now), gapNs: String(gap), seq: row.seq });
    }
    previous = now;
  }
  if (end - previous > rules.sampleGap) {
    states.push({ throughNs: release, gapNs: String(end - previous), seq: cycle.stages.finish });
  }
  return states;
}

function evaluate(cycle, rules) {
  const record = { lane: cycle.lane, cycle: cycle.cycle, sourceState: cycle.state };
  if (cycle.state === 'uncertain') {
    return { ...record, status: 'insufficient-evidence', issues: cycle.issues, checks: null };
  }
  const source = stageIndex(cycle);
  const stages = stageChecks(cycle, rules, source);
  const settle = modelSettle(cycle, rules, source);
  const gaps = panelCoverage(cycle, rules);
  const overLimit = stages.some(item => !item.within) || settle?.within === false;
  let status = 'within-envelope';
  if (overLimit) {
    status = 'outside-envelope';
  } else if (gaps.length || cycle.state === 'cancelled' || !settle) {
    status = 'insufficient-evidence';
  }
  return {
    ...record, status, issues: [],
    checks: {
      stages, settle,
      sampleCoverage: { gapBudgetNs: String(rules.sampleGap), gaps }
    }
  };
}

export function evaluateEnvelope(plan, side) {
  const cycles = side.cycles.map(cycle => evaluate(cycle, plan.envelope));
  const counts = { 'within-envelope': 0, 'outside-envelope': 0, 'insufficient-evidence': 0 };
  for (const item of cycles) counts[item.status] += 1;
  let status = 'within-envelope';
  if (counts['outside-envelope']) {
    status = 'outside-envelope';
  } else if (counts['insufficient-evidence'] || side.unmanaged.length) {
    status = 'insufficient-evidence';
  }
  return { status, counts, cycles };
}
