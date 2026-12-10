import { check } from '../contracts.mjs';

function countBy(entries, classify) {
  const previous = new Map();
  for (const item of entries) {
    const key = classify(item);
    previous.set(key, (previous.get(key) ?? 0) + 1);
  }
  return Object.fromEntries([...previous].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function occurrence(records, issues, losses) {
  const known = new Map(records.map(record => [record.seq, record]));
  return issues.map(({ reason, seq }) => {
    const record = known.get(seq) ?? losses.get(seq);
    return {
      reason, seq,
      source: record?.source ?? null,
      atNs: record?.atNs ?? null
    };
  });
}

function sideView(data, lane) {
  const cycles = lane === null ? data.cycles : data.cycles.filter(row => row.lane === lane);
  const losses = new Map(data.losses.map(record => [record.seq, record]));
  const unresolved = cycles.flatMap(row =>
    occurrence(row.observations, row.issues, losses).map(issue =>
      ({ lane: row.lane, cycle: row.cycle, ...issue })));
  return {
    capture: data.capture,
    build: data.image.build,
    byCycle: countBy(cycles, row => row.state),
    byIssue: countBy(unresolved, row => row.reason),
    unresolved,
    clocks: data.clocks.map(row => ({
      source: row.source, errorNs: row.errorNs ?? '0',
      unsynced: row.unsynced.length, invalidSpans: row.invalidSpans
    })),
    unmanaged: data.unmanaged.filter(row => lane === null || row.lane === lane)
      .map(row => ({ seq: row.seq, lane: row.lane, cycle: row.cycle, type: row.type }))
  };
}

export function summarizeReport(report, lane = null) {
  const lanes = lane === null ? report.lanes : report.lanes.filter(row => row.lane === lane);
  check(lanes.length > 0, 'record-not-found', '报告中没有所选试验线');
  return {
    campaign: report.campaign, plan: report.plan,
    lane,
    baseline: sideView(report.baseline, lane),
    candidate: sideView(report.candidate, lane),
    decision: report.decision.verdict,
    envelope: {
      baseline: report.envelope.baseline.status,
      candidate: report.envelope.candidate.status
    },
    lanes
  };
}
