import { difference } from '../contracts.mjs';
import { latencySpan, pairUncertaintyNs } from '../timing/ordering.mjs';

const phaseNames = ['drive', 'settle', 'finish'];

function stageIndex(cycle) {
  return new Map(cycle.observations.map(item => [item.seq, item]));
}

function point(row) {
  return row ? { seq: row.seq, atNs: row.atNs, reading: row.argument, image: row.image } : null;
}

// 绝对阶段期限独立核对：以“请求→该阶段”延迟的最坏区间对照期限。
// 只有最坏情况仍不超期才确认 within；最好情况仍超期为 over；
// 区间跨期限为 uncertain（误差可能导致超预算，不能判为通过）。
function stageChecks(cycle, rules, events) {
  const request = events.get(cycle.request);
  if (!request?.atNs) return [];
  const markers = [];
  for (const phase of phaseNames) {
    const obs = events.get(cycle.stages[phase]);
    if (obs?.atNs != null) {
      const actual = BigInt(obs.atNs) - BigInt(request.atNs);
      const max = rules[phase];
      const span = latencySpan(request, obs);
      const best = span ? BigInt(span.bestCaseNs) : actual;
      const worst = span ? BigInt(span.worstCaseNs) : actual;
      let state = 'within';
      if (worst <= max) state = 'within';
      else if (best > max) state = 'over';
      else state = 'uncertain';
      markers.push({
        phase,
        actualNs: actual.toString(),
        limitNs: max.toString(),
        within: state === 'within',
        state,
        bestCaseNs: best.toString(),
        worstCaseNs: worst.toString(),
        uncertaintyNs: span?.uncertaintyNs ?? '0',
        evidence: point(obs)
      });
    }
  }
  return markers;
}

// 水位验收按“稳定前最近样本”的全部合理候选逐一核对。
// 候选读数一致合格才确认通过；一致超差为不通过；随先后解释变化为 uncertain。
function modelSettle(spec, rules, events, cycle) {
  const primary = events.get(spec.sample);
  if (!primary?.atNs) return null;
  const deviation = difference(primary.argument, spec.setpointMm);
  const candidateSeqs = cycle.timing?.sampleSelection?.candidateSeqs;
  const rows = Array.isArray(candidateSeqs) && candidateSeqs.length
    ? candidateSeqs.map(seq => events.get(seq)).filter(row => row?.atNs != null)
    : [primary];
  const candidates = rows.map(row => {
    const candidateDeviation = difference(row.argument, spec.setpointMm);
    return {
      seq: row.seq,
      mm: row.argument,
      deviationMm: candidateDeviation,
      within: candidateDeviation <= rules.settleError
    };
  });
  const allWithin = candidates.every(item => item.within);
  const allOver = candidates.every(item => !item.within);
  const state = allWithin ? 'within' : allOver ? 'over' : 'ambiguous';
  return {
    targetMm: spec.setpointMm,
    deviationMm: deviation,
    limitMm: rules.settleError,
    within: state === 'within',
    state,
    evidence: point(primary),
    candidates
  };
}

function gapEntry(previousRow, row, seq, rules) {
  const previous = BigInt(previousRow.atNs);
  const now = BigInt(row.atNs);
  const gap = now - previous;
  const uncertainty = pairUncertaintyNs(previousRow, row);
  const worst = gap + uncertainty;
  const uncertain = uncertainty > 0n && gap <= rules.sampleGap && worst > rules.sampleGap;
  return {
    throughNs: row.atNs,
    gapNs: gap.toString(),
    seq,
    bestCaseGapNs: (gap - uncertainty).toString(),
    worstCaseGapNs: worst.toString(),
    uncertaintyNs: uncertainty.toString(),
    uncertain
  };
}

function panelCoverage(cycle, rules, events) {
  const states = [];
  const release = events.get(cycle.stages.finish);
  const started = events.get(cycle.request);
  if (release?.atNs == null || started?.atNs == null) return states;
  const values = cycle.observations.filter(row => row.type === 'level' && row.atNs !== null);
  const end = BigInt(release.atNs);
  let previousRow = started;
  for (const row of values) {
    const entry = gapEntry(previousRow, row, row.seq, rules);
    if (BigInt(entry.worstCaseGapNs) > rules.sampleGap) states.push(entry);
    previousRow = row;
  }
  const finalGap = gapEntry(previousRow, release, cycle.stages.finish, rules);
  if (BigInt(finalGap.worstCaseGapNs) > rules.sampleGap) states.push(finalGap);
  return states;
}

function evaluate(cycle, rules) {
  const record = { lane: cycle.lane, cycle: cycle.cycle, sourceState: cycle.state };
  if (cycle.state === 'uncertain') {
    return { ...record, status: 'insufficient-evidence', issues: cycle.issues, checks: null };
  }
  const source = stageIndex(cycle);
  const stages = stageChecks(cycle, rules, source);
  const settle = modelSettle(cycle, rules, source, cycle);
  const gaps = panelCoverage(cycle, rules, source);
  const timingUncertainties = [];
  for (const marker of stages) {
    if (marker.state === 'uncertain') {
      timingUncertainties.push({
        kind: 'deadline-near-error', phase: marker.phase,
        actualNs: marker.actualNs, limitNs: marker.limitNs,
        bestCaseNs: marker.bestCaseNs, worstCaseNs: marker.worstCaseNs,
        uncertaintyNs: marker.uncertaintyNs, seq: marker.evidence?.seq ?? null
      });
    }
  }
  if (settle?.state === 'ambiguous') {
    timingUncertainties.push({
      kind: 'settle-sample-order-ambiguous',
      candidateSeqs: settle.candidates.map(item => item.seq),
      candidates: settle.candidates
    });
  }
  for (const gap of gaps.filter(item => item.uncertain)) {
    timingUncertainties.push({
      kind: 'sample-gap-near-error', seq: gap.seq,
      gapNs: gap.gapNs, worstCaseGapNs: gap.worstCaseGapNs,
      limitNs: rules.sampleGap.toString()
    });
  }
  const robustOver = stages.some(item => item.state === 'over') || settle?.state === 'over';
  const marginal = stages.some(item => item.state === 'uncertain') ||
    settle?.state === 'ambiguous' || gaps.some(item => item.uncertain);
  let status = 'within-envelope';
  if (robustOver) {
    status = 'outside-envelope';
  } else if (marginal || gaps.length || cycle.state === 'cancelled' || !settle) {
    status = 'insufficient-evidence';
  }
  return {
    ...record, status, issues: [],
    checks: {
      stages, settle,
      sampleCoverage: { gapBudgetNs: String(rules.sampleGap), gaps }
    },
    timingUncertainties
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
