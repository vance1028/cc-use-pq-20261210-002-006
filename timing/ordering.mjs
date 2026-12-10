// 校时误差范围下的先后关系分析。
//
// 模型约定：
// - 计划声明的 clockErrorNs 是每个采集源时钟（sensor / firmware）校时读数的
//   绝对误差上界 E。同一源的全部观测共享同一个校时偏差实现，因此它们的时刻
//   区间彼此关联：公共偏移在两两差值中相消，同源观测的先后仍由投影中心时刻
//   （以及严格递增的本地计数）确定，不能把同一时钟的观测各自当成独立抖动。
// - 不同源（例如传感器水位样本与台架程序的 settle 反馈）的校时偏差相互独立，
//   一对跨源观测的相对时刻最坏组合不确定度为 E_a + E_b。
// - 所有时间边界均以十进制纳秒字符串进入报告，内部使用 BigInt 运算。

export function rowErrorNs(row) {
  if (!row || row.uncertaintyNs === null || row.uncertaintyNs === undefined) {
    return 0n;
  }
  return BigInt(row.uncertaintyNs);
}

// 一对观测在“差值”上的相关不确定度：同源相消为零，异源取误差上界之和。
export function pairUncertaintyNs(a, b) {
  if (!a || !b) return 0n;
  if (a.source === b.source) return 0n;
  return rowErrorNs(a) + rowErrorNs(b);
}

export function centerGapNs(a, b) {
  // 返回 b 的中心时刻减去 a 的中心时刻。
  return BigInt(b.atNs) - BigInt(a.atNs);
}

function compareClockOrder(a, b) {
  const left = BigInt(a.atNs);
  const right = BigInt(b.atNs);
  if (left !== right) return left < right ? -1 : 1;
  return a.seq - b.seq;
}

// 稳健先后判定：a 相对 b。
// gap = t_b - t_a，u 为相关不确定度。
// gap >= u 时所有合理解释下 a 都不晚于 b（边界取等仍满足 <=）；
// gap <= -u 时 a 必然晚于 b；其余情况两种先后都无法排除。
export function robustOrder(a, b) {
  if (!a?.atNs || !b?.atNs) return 'unknown';
  const gap = centerGapNs(a, b);
  const uncertainty = pairUncertaintyNs(a, b);
  if (gap >= uncertainty) return 'before';
  if (gap <= -uncertainty) return 'after';
  return 'ambiguous';
}

// 阶段时刻相对本周期 request 的延迟区间。
export function latencySpan(request, stage) {
  if (!request?.atNs || !stage?.atNs) return null;
  const center = BigInt(stage.atNs) - BigInt(request.atNs);
  const uncertainty = pairUncertaintyNs(request, stage);
  return {
    centerNs: center.toString(),
    uncertaintyNs: uncertainty.toString(),
    bestCaseNs: (center - uncertainty).toString(),
    worstCaseNs: (center + uncertainty).toString()
  };
}

// 两个运行的同阶段延迟差与比较容差的三态判定。
// centerDelta = candidateCenter - baselineCenter；
// uncertaintySum = 两侧延迟区间半宽之和。
export function classifyPhaseDelta(centerDelta, uncertaintySum, toleranceNs) {
  const delta = BigInt(centerDelta);
  const width = BigInt(uncertaintySum ?? '0');
  const tolerance = BigInt(toleranceNs);
  const absolute = delta < 0n ? -delta : delta;
  if (absolute - width > tolerance) return 'diverged';
  if (absolute + width <= tolerance) return 'matched';
  return 'ambiguous';
}

// 枚举“稳定阶段之前最近水位样本”的全部合理选择。
//
// 水位样本属于 sensor 时钟，settle 反馈属于 firmware 时钟。设两者中心时刻为
// l_i 与 s，各自公共偏差为 δ_sensor、δ_firmware（|δ| <= E），令
// q = δ_firmware - δ_sensor ∈ [-U, U]，U = E_sensor + E_firmware。
// 样本 L_i 不晚于 settle 当且仅当 q >= l_i - s。水位样本自身次序固定，
// 因此 q 取到两端时选出的样本之间的所有样本都是某个合理解释下的“最近读数”。
export function planLevelSelection(levels, settle) {
  if (!settle || settle.atNs == null) return null;
  const ordered = (levels ?? [])
    .filter(row => row && row.type === 'level' && row.atNs !== null)
    .slice()
    .sort(compareClockOrder);
  const settleCenter = BigInt(settle.atNs);
  const settleError = rowErrorNs(settle);
  const levelError = ordered.length ? rowErrorNs(ordered[0]) : 0n;
  const combined = ordered.length && ordered[0].source === settle.source
    ? 0n : levelError + settleError;
  const thresholds = ordered.map(row => BigInt(row.atNs) - settleCenter);

  const selectedIndexAt = q => {
    let index = -1;
    for (let i = 0; i < thresholds.length; i += 1) {
      if (thresholds[i] <= q) index = i;
    }
    return index;
  };

  const centerIndex = selectedIndexAt(0n);
  const lowIndex = selectedIndexAt(-combined);
  const highIndex = selectedIndexAt(combined);
  const firstIndex = lowIndex < 0 ? 0 : lowIndex;
  const candidates = highIndex >= 0 ? ordered.slice(firstIndex, highIndex + 1) : [];
  const centerSeq = centerIndex >= 0 ? ordered[centerIndex].seq : null;
  const candidateSeqs = candidates.map(row => row.seq);
  return {
    settleSeq: settle.seq,
    centerSampleSeq: centerSeq,
    candidateSeqs,
    candidates,
    combinedUncertaintyNs: combined.toString(),
    qMinNs: (-combined).toString(),
    qMaxNs: combined.toString(),
    ambiguous: candidateSeqs.length > 1 ||
      (centerSeq !== null && candidateSeqs.some(seq => seq !== centerSeq))
  };
}

// 对两侧候选水位读数做笛卡尔积，判定水位差状态是否对所有解释一致。
export function classifyLevelCandidates(baselineCandidates, candidateCandidates, toleranceMm) {
  const left = baselineCandidates ?? [];
  const right = candidateCandidates ?? [];
  if (!left.length || !right.length) return null;
  let matched = 0;
  let diverged = 0;
  let minDelta = null;
  let maxDelta = null;
  const pairs = [];
  for (const a of left) {
    for (const b of right) {
      const delta = Math.abs(Number(a.argument) - Number(b.argument));
      const isDiverged = delta > toleranceMm;
      if (isDiverged) diverged += 1;
      else matched += 1;
      minDelta = minDelta === null ? delta : Math.min(minDelta, delta);
      maxDelta = maxDelta === null ? delta : Math.max(maxDelta, delta);
      pairs.push({ baselineSeq: a.seq, candidateSeq: b.seq, deltaMm: delta, diverged: isDiverged });
    }
  }
  const state = diverged === 0 ? 'matched' : matched === 0 ? 'diverged' : 'ambiguous';
  return {
    state,
    possibleStates: state === 'ambiguous' ? ['matched', 'diverged'] : [state],
    minDeltaMm: minDelta,
    maxDeltaMm: maxDelta,
    pairs
  };
}
