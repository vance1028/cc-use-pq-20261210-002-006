import { check, difference } from '../contracts.mjs';
import { cycleKey } from './plan.mjs';
import { pairUncertaintyNs } from '../timing/ordering.mjs';

function recorded(trial, side, lane, cycle) {
  const row = trial[side].cycles.find(candidate =>
    cycleKey(candidate.lane, candidate.cycle) === cycleKey(lane, cycle));
  check(row, 'record-not-found', '计划没有该试验线和周期');
  return row;
}

function compareTime(left, right) {
  if (left.atNs === null) return right.atNs === null ? left.seq - right.seq : 1;
  if (right.atNs === null) return -1;
  const delta = BigInt(left.atNs) - BigInt(right.atNs);
  return delta < 0n ? -1 : delta > 0n ? 1 : left.seq - right.seq;
}

function traceRow(side, record, origin, originRecord) {
  const relative = origin !== null && record.atNs !== null
    ? BigInt(record.atNs) - origin : null;
  // 相对请求时点的区间按相关性合成：同源时钟公共偏差相消，跨源才叠加两侧上界。
  const relativeUncertainty = relative !== null && originRecord
    ? pairUncertaintyNs(record, originRecord) : 0n;
  return {
    side,
    source: record.source,
    seq: record.seq,
    type: record.type,
    atNs: record.atNs,
    rawTick: record.rawTick,
    relativeNs: relative === null ? null : relative.toString(),
    relativeLoNs: relative === null ? null : (relative - relativeUncertainty).toString(),
    relativeHiNs: relative === null ? null : (relative + relativeUncertainty).toString(),
    uncertaintyNs: record.uncertaintyNs ?? '0',
    loNs: record.loNs ?? null,
    hiNs: record.hiNs ?? null,
    argument: record.argument,
    attribution: record.image,
    reason: record.timingIssue ?? record.attributionIssue
  };
}

function readSide(trial, side, lane, cycle, window) {
  const row = recorded(trial, side, lane, cycle);
  const clocks = new Map(trial[side].clocks.map(clock => [clock.source,
    new Map(clock.anchors.map(anchor => [anchor.seq, anchor]))]));
  const originRecord = row.observations.find(record => record.seq === row.request) ?? null;
  const rawStart = originRecord?.atNs ?? null;
  const origin = rawStart === null ? null : BigInt(rawStart);
  const unknown = [];
  const events = [];
  const anchors = new Map();
  for (const record of row.observations) {
    const item = traceRow(side, record, origin, originRecord);
    if (item.relativeNs === null) {
      unknown.push(item);
    } else {
      const distance = BigInt(item.relativeNs);
      if (distance < window.first || distance > window.last) {
        continue;
      }
      events.push(item);
    }
    for (const seq of record.anchors) {
      const point = clocks.get(record.source)?.get(seq);
      check(point, 'proof-report-mismatch', '报告中的校时引用不存在');
      anchors.set(seq, { ...point, source: record.source });
    }
  }
  events.sort(compareTime);
  return {
    trial: row.state,
    capture: trial[side].capture,
    originNs: rawStart,
    events,
    unknown,
    anchors: [...anchors.values()].sort((a, b) => a.seq - b.seq),
    issues: row.issues,
    timing: row.timing ?? null
  };
}

function relativeOrder(a, b) {
  const ta = BigInt(a.relativeNs);
  const tb = BigInt(b.relativeNs);
  if (ta !== tb) return ta < tb ? -1 : 1;
  return a.side === b.side ? a.seq - b.seq : a.side === 'baseline' ? -1 : 1;
}

function milestones(events, right, tolerance) {
  const pairTypes = new Set(['request', 'drive', 'settle', 'finish']);
  const output = [];
  for (const name of pairTypes) {
    const a = events.filter(row => row.type === name);
    const b = right.filter(row => row.type === name);
    const paired = a.length === 1 && b.length === 1;
    output.push({
      stage: name,
      baseline: a.map(row => row.seq),
      candidate: b.map(row => row.seq),
      withinTolerance: paired ? difference(BigInt(a[0].relativeNs), BigInt(b[0].relativeNs)) <= tolerance : null
    });
  }
  return output;
}

export function reviewWindow(report, lane, cycle, first, last, tolerance) {
  check(first <= last, 'invalid-window', '试验窗口的起点不得晚于终点');
  const range = { first, last };
  const baseline = readSide(report, 'baseline', lane, cycle, range);
  const candidate = readSide(report, 'candidate', lane, cycle, range);
  return {
    campaign: report.campaign, plan: report.plan, lane, cycle,
    relativeWindowNs: [String(first), String(last)],
    baseline,
    candidate,
    chronology: [...baseline.events, ...candidate.events].sort(relativeOrder),
    milestones: milestones(baseline.events, candidate.events, tolerance)
  };
}
