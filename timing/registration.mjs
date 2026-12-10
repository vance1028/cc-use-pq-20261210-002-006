import { check, difference } from '../contracts.mjs';

const billion = 1_000_000_000n;
const million = 1_000_000n;
const clockNames = ['sensor', 'firmware'];

function clearAnchors(records) {
  return records.filter(row => row.type === 'sync').map(row => ({
    tick: row.tick, ns: row.reference, seq: row.seq
  }));
}

function validateSegment(left, right, hz, plan) {
  if (right.ns <= left.ns) {
    return 'reference-not-increasing';
  }
  const span = right.ns - left.ns;
  if (span > plan.maxAnchorSpan) {
    return 'anchor-span-exceeded';
  }
  const elapsedTicks = right.tick - left.tick;
  const expected = elapsedTicks * billion;
  const measured = span * hz;
  if (difference(expected, measured) * million > expected * BigInt(plan.maxDriftPpm)) {
    return 'drift-exceeded';
  }
  return null;
}

function translated(record, segments, errorNs) {
  let low = 0;
  let high = segments.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (segments[mid].right.tick < record.tick) low = mid + 1;
    else high = mid;
  }
  const segment = segments[low];
  const uncertainty = errorNs.toString();
  if (!segment || record.tick < segment.left.tick) {
    return { ns: null, loNs: null, hiNs: null, uncertaintyNs: uncertainty, anchors: [], timingIssue: 'unbracketed' };
  }
  const anchors = [segment.left.seq, segment.right.seq];
  if (segment.problem) {
    return { ns: null, loNs: null, hiNs: null, uncertaintyNs: uncertainty, anchors, timingIssue: segment.problem };
  }
  const since = record.tick - segment.left.tick;
  const duration = segment.right.ns - segment.left.ns;
  const ticks = segment.right.tick - segment.left.tick;
  const center = segment.left.ns + (since * duration + ticks / 2n) / ticks;
  return {
    ns: center,
    loNs: (center - errorNs).toString(),
    hiNs: (center + errorNs).toString(),
    uncertaintyNs: uncertainty,
    anchors,
    timingIssue: null
  };
}

export function alignCapture(capture, plan) {
  check(capture.rate === plan.tickHz, 'scenario-mismatch', '采集频率与试验计划不同');
  const errorNs = plan.clockErrorNs ?? 0n;
  const observed = [];
  const clocks = [];
  for (const name of clockNames) {
    const records = capture.records.filter(row => row.source === name);
    const anchors = clearAnchors(records);
    const segments = [];
    for (let index = 1; index < anchors.length; index += 1) {
      const left = anchors[index - 1];
      const right = anchors[index];
      segments.push({ left, right, problem: validateSegment(left, right, BigInt(capture.rate), plan) });
    }
    const unsynced = [];
    for (const record of records) {
      if (record.type !== 'sync') {
        const position = translated(record, segments, errorNs);
        if (position.timingIssue) {
          unsynced.push(record.seq);
        }
        observed.push({ ...record, ...position });
      }
    }
    clocks.push({
      source: name,
      errorNs: errorNs.toString(),
      anchors: anchors.map(anchor => ({ ...anchor, tick: String(anchor.tick), ns: String(anchor.ns) })),
      invalidSpans: segments.filter(item => item.problem).map(item => ({
        first: item.left.seq, last: item.right.seq, problem: item.problem
      })),
      unsynced
    });
  }
  observed.sort((a, b) => a.seq - b.seq);
  return { observed, clocks };
}
