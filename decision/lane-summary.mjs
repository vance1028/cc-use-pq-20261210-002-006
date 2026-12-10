const states = ['matched', 'diverged', 'not-observed', 'ambiguous'];
const matchedStages = ['drive', 'settle', 'level-at-settle', 'finish', 'completion'];

function stageCounts() {
  return Object.fromEntries(matchedStages.map(stage => [stage,
    Object.fromEntries(states.map(state => [state, 0]))]));
}

function knownDifferences(decision, result) {
  for (const row of decision.comparison) {
    result.stages[row.stage][row.state] += 1;
    if (row.stage === 'level-at-settle' && row.baselineMm !== null && row.candidateMm !== null) {
      result.maximumLevelDeltaMm = Math.max(result.maximumLevelDeltaMm,
        Math.abs(row.baselineMm - row.candidateMm));
    }
    if (row.baselineDelayNs == null || row.candidateDelayNs == null) {
      continue;
    }
    const skew = BigInt(row.candidateDelayNs) - BigInt(row.baselineDelayNs);
    const absolute = String(skew < 0n ? -skew : skew);
    if (BigInt(absolute) > BigInt(result.maximumStageDeltaNs)) {
      result.maximumStageDeltaNs = absolute;
      result.stageDeltaSource = {
        lane: decision.lane, cycle: decision.cycle, phase: row.stage,
        baselineSeq: row.baselineEvidence?.seq ?? null, candidateSeq: row.candidateEvidence?.seq ?? null
      };
    }
  }
}

function knownIssues(issues) {
  return issues.map(issue => ({ seq: issue.seq, reason: issue.reason }));
}

function container(lane) {
  return {
    lane,
    verdicts: { equivalent: 0, different: 0, inconclusive: 0 },
    envelope: { baseline: {}, candidate: {} },
    stages: stageCounts(),
    firstDifferences: [],
    maximumStageDeltaNs: '0',
    stageDeltaSource: null,
    maximumLevelDeltaMm: 0,
    unresolved: [],
    timingAmbiguities: []
  };
}

function rangeId(item) {
  return `${item.lane}/${item.cycle}`;
}

export function summarizeLanes(comparison, baseline, candidate) {
  const sides = { baseline, candidate };
  const index = new Map(Object.entries(sides).map(([name, data]) => [name,
    new Map(data.cycles.map(item => [rangeId(item), item.status]))]));
  const lanes = new Map();
  for (const cycle of comparison.cycles) {
    if (!lanes.has(cycle.lane)) lanes.set(cycle.lane, container(cycle.lane));
    const lane = lanes.get(cycle.lane);
    lane.verdicts[cycle.verdict] += 1;
    for (const [name, source] of index) {
      const state = source.get(rangeId(cycle));
      lane.envelope[name][state] = (lane.envelope[name][state] ?? 0) + 1;
    }
    if (cycle.verdict === 'inconclusive') {
      const ambiguities = (cycle.ambiguities ?? []).map(item => ({
        stage: item.stage,
        reason: item.reason,
        blocking: item.blocking ?? true,
        possibleStates: item.possibleStates ?? [],
        observations: item.observations ?? []
      }));
      lane.unresolved.push({
        cycle: cycle.cycle,
        baseline: knownIssues(cycle.baselineIssues),
        candidate: knownIssues(cycle.candidateIssues),
        ambiguities
      });
      for (const item of ambiguities) {
        lane.timingAmbiguities.push({ cycle: cycle.cycle, ...item });
      }
      continue;
    }
    knownDifferences(cycle, lane);
    for (const item of cycle.ambiguities ?? []) {
      lane.timingAmbiguities.push({
        cycle: cycle.cycle,
        stage: item.stage,
        reason: item.reason,
        blocking: item.blocking ?? false,
        possibleStates: item.possibleStates ?? [],
        observations: item.observations ?? []
      });
    }
    if (cycle.firstDifference !== null) {
      lane.firstDifferences.push({ cycle: cycle.cycle, stage: cycle.firstDifference });
    }
  }
  return [...lanes.values()];
}
