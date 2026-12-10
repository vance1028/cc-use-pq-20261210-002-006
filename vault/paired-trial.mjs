import { BenchImage } from '../capture/elf-image.mjs';
import { decodeCapture } from '../capture/frames.mjs';
import { check } from '../contracts.mjs';
import { alignCapture } from '../timing/registration.mjs';
import { TrialPlan } from '../trial/plan.mjs';
import { reconstruct } from '../trial/cycles.mjs';
import { summarizeLanes } from '../decision/lane-summary.mjs';
import { evaluateEnvelope } from '../decision/envelope.mjs';
import { compareTrials } from '../decision/contrast.mjs';

function summarize(plan, captureBytes, imageBytes) {
  const capture = decodeCapture(captureBytes);
  const image = new BenchImage(imageBytes);
  check(capture.build === image.buildId, 'build-mismatch', '采集构建 ID 与提交的 ELF 不相符');
  const alignment = alignCapture(capture, plan);
  return {
    capture: capture.digest,
    records: capture.records.length,
    image: image.describe(),
    clocks: alignment.clocks,
    ...reconstruct(plan, image, alignment)
  };
}

export function comparePair(input, baselineCapture, baselineImage, candidateCapture, candidateImage) {
  const plan = new TrialPlan(input);
  const baseline = summarize(plan, baselineCapture, baselineImage);
  const candidate = summarize(plan, candidateCapture, candidateImage);
  const decision = compareTrials(plan, baseline, candidate);
  const envelope = {
    baseline: evaluateEnvelope(plan, baseline),
    candidate: evaluateEnvelope(plan, candidate)
  };
  return {
    version: 1,
    campaign: plan.snapshot().campaign,
    plan: plan.digest,
    clockErrorNs: plan.clockErrorNs.toString(),
    baseline,
    candidate,
    decision,
    envelope,
    lanes: summarizeLanes(decision, envelope.baseline, envelope.candidate)
  };
}

function sourceAt(side, seq) {
  const anchor = side.clocks.flatMap(clock =>
    clock.anchors.map(anchor => ({ source: clock.source, type: 'sync', ...anchor }))
  ).find(row => row.seq === seq);
  if (anchor) return { scope: 'clock', record: anchor };
  const loss = side.losses.find(row => row.seq === seq);
  if (loss) return { scope: 'loss', record: loss };
  const outside = side.unmanaged.find(row => row.seq === seq);
  if (outside) return { scope: 'outside-plan', record: outside };
  for (const row of side.cycles) {
    const record = row.observations.find(item => item.seq === seq);
    if (record) {
      return { scope: 'cycle', lane: row.lane, cycle: row.cycle, state: row.state, record };
    }
  }
  return null;
}

export function explain(report, name, seq) {
  check(name === 'baseline' || name === 'candidate', 'usage', '请选择 baseline 或 candidate');
  const side = report[name];
  const selected = sourceAt(side, seq);
  check(selected, 'record-not-found', '记录序号超出本次试验的证据范围');
  const mention = [];
  const ambiguityMention = [];
  if (selected.scope === 'cycle') {
    const cycle = report.decision.cycles.find(row => row.lane === selected.lane && row.cycle === selected.cycle);
    for (const part of cycle.comparison) {
      if (part[`${name}Evidence`]?.seq === seq) {
        mention.push({ stage: part.stage, state: part.state });
      }
    }
    for (const ambiguity of cycle.ambiguities ?? []) {
      if ((ambiguity.observations ?? []).some(item => item.side === name && item.seq === seq)) {
        ambiguityMention.push({
          stage: ambiguity.stage,
          reason: ambiguity.reason,
          blocking: ambiguity.blocking ?? true,
          possibleStates: ambiguity.possibleStates ?? []
        });
      }
    }
  }
  return {
    campaign: report.campaign,
    side: name,
    capture: side.capture,
    build: side.image.build,
    ...selected,
    decisionEvidence: mention,
    ambiguityEvidence: ambiguityMention
  };
}
