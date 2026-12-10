import { difference } from '../contracts.mjs';
import {
  classifyLevelCandidates,
  classifyPhaseDelta,
  latencySpan
} from '../timing/ordering.mjs';

const markers = ['drive', 'settle', 'finish'];

function at(cycle, seq) {
  return cycle.observations.find(row => row.seq === seq);
}

function link(row) {
  return row ? { seq: row.seq, atNs: row.atNs, anchors: row.anchors, image: row.image } : null;
}

function delayCenter(cycle, stage) {
  const item = at(cycle, cycle.stages[stage]);
  const request = at(cycle, cycle.request);
  if (!item || item.atNs === null || !request || request.atNs === null) return null;
  return BigInt(item.atNs) - BigInt(request.atNs);
}

function candidateRows(cycle, centerRow) {
  const seqs = cycle.timing?.sampleSelection?.candidateSeqs;
  if (Array.isArray(seqs) && seqs.length) {
    return seqs.map(seq => at(cycle, seq)).filter(row => row && row.atNs !== null);
  }
  return centerRow && centerRow.atNs !== null ? [centerRow] : [];
}

function candidateLinks(rows) {
  return rows.map(row => ({
    seq: row.seq,
    type: row.type,
    atNs: row.atNs,
    loNs: row.loNs ?? null,
    hiNs: row.hiNs ?? null,
    uncertaintyNs: row.uncertaintyNs ?? '0',
    argumentMm: row.argument
  }));
}

function compareStage(plan, left, right, stage) {
  const baseline = delayCenter(left, stage);
  const candidate = delayCenter(right, stage);
  const baselineRow = at(left, left.stages[stage]);
  const candidateRow = at(right, right.stages[stage]);
  let state = 'matched';
  let range = null;
  if (baseline === null || candidate === null) {
    state = baseline === candidate ? 'not-observed' : 'diverged';
  } else {
    // 阶段时差的容差判定仍以投影中心延迟为准（与既有精确档案一致）；
    // 校时误差区间作为附加证据给出，并标注容差结论在误差下是否仍稳健。
    state = difference(baseline, candidate) > plan.maxPhaseDelta ? 'diverged' : 'matched';
    const baselineSpan = latencySpan(at(left, left.request), baselineRow);
    const candidateSpan = latencySpan(at(right, right.request), candidateRow);
    const uncertaintySum = BigInt(baselineSpan?.uncertaintyNs ?? '0') +
      BigInt(candidateSpan?.uncertaintyNs ?? '0');
    const centerDelta = candidate - baseline;
    const errorState = classifyPhaseDelta(centerDelta, uncertaintySum, plan.maxPhaseDelta);
    range = {
      centerDeltaNs: centerDelta.toString(),
      baselineDelayRangeNs: [baselineSpan.bestCaseNs, baselineSpan.worstCaseNs],
      candidateDelayRangeNs: [candidateSpan.bestCaseNs, candidateSpan.worstCaseNs],
      deltaRangeNs: [
        (centerDelta - uncertaintySum).toString(),
        (centerDelta + uncertaintySum).toString()
      ],
      combinedUncertaintyNs: uncertaintySum.toString(),
      toleranceNs: plan.maxPhaseDelta.toString(),
      toleranceUnderError: errorState
    };
  }
  return {
    stage,
    state,
    baselineDelayNs: baseline?.toString() ?? null,
    candidateDelayNs: candidate?.toString() ?? null,
    baselineEvidence: link(baselineRow),
    candidateEvidence: link(candidateRow),
    ...range
  };
}

function compareSample(plan, left, right) {
  const aCenter = at(left, left.sample);
  const bCenter = at(right, right.sample);
  const aCandidates = candidateRows(left, aCenter);
  const bCandidates = candidateRows(right, bCenter);
  let state;
  let analysis = null;
  if (!aCandidates.length || !bCandidates.length) {
    state = !aCenter && !bCenter ? 'not-observed' : 'diverged';
  } else {
    const result = classifyLevelCandidates(aCandidates, bCandidates, plan.maxLevelDelta);
    state = result.state;
    analysis = {
      toleranceMm: plan.maxLevelDelta,
      possibleStates: result.possibleStates,
      deltaRangeMm: [result.minDeltaMm, result.maxDeltaMm],
      pairCount: result.pairs.length,
      baselineCandidates: candidateLinks(aCandidates),
      candidateCandidates: candidateLinks(bCandidates)
    };
  }
  return {
    stage: 'level-at-settle',
    state,
    baselineMm: aCenter?.argument ?? null,
    candidateMm: bCenter?.argument ?? null,
    baselineEvidence: link(aCenter),
    candidateEvidence: link(bCenter),
    ...analysis
  };
}

function observationRefs(side, rows) {
  return rows.filter(Boolean).map(row => ({
    side,
    seq: row.seq,
    type: row.type,
    atNs: row.atNs ?? null
  }));
}

// 把状态不确定的比较行翻译成操作员可追查的“无法排除阶段 + 相关观测”。
function buildAmbiguity(row, left, right) {
  const isSample = row.stage === 'level-at-settle';
  const isOrder = row.orderAmbiguity !== undefined;
  const observations = [];
  if (isSample) {
    const leftSettle = at(left, left.stages.settle);
    const rightSettle = at(right, right.stages.settle);
    observations.push(...observationRefs('baseline', [leftSettle]));
    observations.push(...observationRefs('candidate', [rightSettle]));
    for (const item of row.baselineCandidates ?? []) {
      observations.push({ side: 'baseline', seq: item.seq, type: 'level', atNs: item.atNs });
    }
    for (const item of row.candidateCandidates ?? []) {
      observations.push({ side: 'candidate', seq: item.seq, type: 'level', atNs: item.atNs });
    }
  } else {
    const sides = [['baseline', left], ['candidate', right]];
    for (const [name, cycle] of sides) {
      const stageRow = at(cycle, cycle.stages[row.stage]);
      const requestRow = at(cycle, cycle.request);
      observations.push(...observationRefs(name, [requestRow, stageRow]));
    }
  }
  const reason = isSample ? 'level-order-ambiguous'
    : isOrder ? 'milestone-order-ambiguous' : 'phase-delta-ambiguous';
  return {
    stage: row.stage,
    reason,
    possibleStates: row.possibleStates ?? ['matched', 'diverged'],
    orderSides: row.orderAmbiguity?.sides ?? null,
    blocking: false,
    observations
  };
}

// 任一运行内 request→执行阶段的严格先后在误差下无法确认时，
// 把对应比较行标记为顺序歧义，交由统一的首分歧裁决处理。
function applyMilestoneOrder(stages, left, right) {
  const rowByStage = new Map(stages.map(row => [row.stage, row]));
  for (const [name, cycle] of [['baseline', left], ['candidate', right]]) {
    for (const milestone of cycle.timing?.milestones ?? []) {
      if (!milestone.available || milestone.strictAfterRequest) continue;
      const row = rowByStage.get(milestone.phase);
      if (!row) continue;
      row.state = 'ambiguous';
      row.possibleStates = ['request-before-stage', 'stage-before-request'];
      row.orderAmbiguity = {
        sides: [...(row.orderAmbiguity?.sides ?? []), name],
        milestone: {
          seq: milestone.seq,
          centerDelayNs: milestone.centerNs,
          bestCaseNs: milestone.bestCaseNs,
          worstCaseNs: milestone.worstCaseNs,
          uncertaintyNs: milestone.uncertaintyNs
        }
      };
    }
  }
}

// 依据全部合理先后/偏差解释汇总首处分歧。
// 规则：按报告阶段顺序找最早的“必然分歧”；若它之前存在状态 ambiguous 的行，
// 则不同解释会把首处分歧定位到不同阶段（或等价/不同的结论）， cycle 不可肯定。
function resolveCycleVerdict(stages, left, right) {
  const ambiguities = stages
    .filter(row => row.state === 'ambiguous')
    .map(row => buildAmbiguity(row, left, right));
  const firstCertain = stages.findIndex(row => row.state === 'diverged');
  const firstAmbiguous = stages.findIndex(row => row.state === 'ambiguous');
  if (firstCertain === -1 && firstAmbiguous === -1) {
    return { verdict: 'equivalent', firstDifference: null, ambiguities };
  }
  if (firstAmbiguous !== -1 && (firstCertain === -1 || firstAmbiguous < firstCertain)) {
    for (const item of ambiguities) item.blocking = true;
    return { verdict: 'inconclusive', firstDifference: null, ambiguities };
  }
  // 更早的阶段已必然分歧：后续不确定行不改变“首处可证实差异”的定位。
  return { verdict: 'different', firstDifference: stages[firstCertain].stage, ambiguities };
}

export function compareCycle(plan, baseline, candidate) {
  const result = {
    lane: baseline.lane, cycle: baseline.cycle, direction: baseline.direction,
    baselineState: baseline.state, candidateState: candidate.state
  };
  if (baseline.state === 'uncertain' || candidate.state === 'uncertain') {
    return {
      ...result, verdict: 'inconclusive', firstDifference: null, comparison: [],
      baselineIssues: baseline.issues, candidateIssues: candidate.issues,
      timing: { baseline: baseline.timing ?? null, candidate: candidate.timing ?? null },
      ambiguities: []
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
  applyMilestoneOrder(stages, baseline, candidate);
  const resolved = resolveCycleVerdict(stages, baseline, candidate);
  return {
    ...result,
    ...resolved,
    comparison: stages,
    baselineIssues: [], candidateIssues: [],
    timing: {
      clockErrorNs: baseline.timing?.declaredErrorNs ?? '0',
      baseline: baseline.timing ?? null,
      candidate: candidate.timing ?? null
    }
  };
}

export function compareTrials(plan, left, right) {
  const cycles = left.cycles.map((item, index) => compareCycle(plan, item, right.cycles[index]));
  const counts = { equivalent: 0, different: 0, inconclusive: 0 };
  for (const row of cycles) counts[row.verdict] += 1;
  const ambiguities = cycles.flatMap(row =>
    (row.ambiguities ?? []).map(item => ({ lane: row.lane, cycle: row.cycle, ...item })));
  return {
    verdict: left.unmanaged.length || right.unmanaged.length || counts.inconclusive ? 'inconclusive'
      : counts.different ? 'different' : 'equivalent',
    counts,
    unmanaged: { baseline: left.unmanaged.length, candidate: right.unmanaged.length },
    cycles,
    ambiguities
  };
}
