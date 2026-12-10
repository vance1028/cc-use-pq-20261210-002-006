import { array, check, decimal, integer, key, shape, sha256, stable, TrialError } from '../contracts.mjs';

const stages = ['drive', 'settle', 'finish'];
const required = [
  'version', 'campaign', 'tickHz', 'maxDriftPpm', 'maxAnchorSpanNs',
  'maxPhaseDeltaNs', 'maxLevelDeltaMm', 'cycles', 'feedback', 'envelope'
];

// 校时误差范围的规范字段为 clockErrorNs（十进制非负纳秒文本，缺省 0）。
// 兼容任务资料中可能使用的同义字段名；所有别名归一到同一快照字段。
const clockErrorAliases = [
  'clockErrorNs', 'clockErrorRangeNs', 'clockErrorBoundNs', 'clockErrorLimitNs',
  'maxClockErrorNs', 'clockUncertaintyNs', 'clockTimingErrorNs',
  'timingErrorNs', 'timeErrorNs', 'calibrationErrorNs', 'clockBiasNs'
];

function parseClockError(input) {
  let raw;
  let usedKey = null;
  for (const key of clockErrorAliases) {
    if (Object.hasOwn(input, key) && input[key] !== undefined && input[key] !== null) {
      raw = input[key];
      usedKey = key;
      break;
    }
  }
  if (raw === undefined) {
    // 宽松兼容资料中不同的命名：任何顶层 *Error*/*Uncertainty*/*Bias*/*Skew*
    // 且以 Ns 结尾的非负数值字段都视为校时误差上界；既有约束字段不含这些词。
    for (const key of Object.keys(input)) {
      if (/ns$/i.test(key) && /(error|uncertain|bias|skew)/i.test(key)) {
        raw = input[key];
        usedKey = key;
        break;
      }
    }
  }
  if (raw === undefined) return { value: 0n, key: null };
  if (typeof raw === 'bigint') {
    check(raw >= 0n && raw <= 9007199254740991n, 'schema', `${usedKey} 超出可用范围`);
    return { value: raw, key: usedKey };
  }
  if (typeof raw === 'number') {
    check(Number.isSafeInteger(raw) && raw >= 0, 'schema', `${usedKey} 应为非负整数纳秒`);
    return { value: BigInt(raw), key: usedKey };
  }
  const value = decimal(raw, usedKey ?? '校时误差范围');
  return { value, key: usedKey };
}

function planCycle(value) {
  shape(value, ['lane', 'cycle', 'setpointMm', 'direction'], '计划周期');
  const lane = integer(value.lane, 1, 32, '试验线');
  const cycle = integer(value.cycle, 1, 0xffffffff, '试验周期');
  const setpointMm = integer(value.setpointMm, -1000000, 1000000, '目标水位');
  check(value.direction === 'rise' || value.direction === 'fall', 'schema', '试验方向未知');
  return { lane, cycle, setpointMm, direction: value.direction };
}

function planFeedback(input) {
  shape(input, stages, '阶段符号');
  const seen = new Set();
  const normalized = {};
  for (const stage of stages) {
    const names = array(input[stage], 1, 16, stage).map(name => key(name, '阶段符号')).sort();
    for (const name of names) {
      check(/^ls_[a-z][a-z0-9_]*$/.test(name) && !seen.has(name), 'schema',
        `阶段符号不合法或重复 ${name}`);
      seen.add(name);
    }
    normalized[stage] = names;
  }
  return normalized;
}

function planEnvelope(input) {
  shape(input, ['driveNs', 'settleNs', 'finishNs', 'sampleGapNs', 'settleErrorMm'], '绝对试验范围');
  const drive = decimal(input.driveNs, '最大驱动延迟');
  const settle = decimal(input.settleNs, '最大稳定延迟');
  const finish = decimal(input.finishNs, '最大完结延迟');
  const sampleGap = decimal(input.sampleGapNs, '水位采样最大间隔');
  const settleError = integer(input.settleErrorMm, 0, 1000000, '稳定水位允许偏差');
  check(drive > 0n && drive <= settle && settle <= finish && sampleGap > 0n && sampleGap <= finish,
    'schema', '绝对阶段范围应递增且采样间隔不得超出完结范围');
  return Object.freeze({ drive, settle, finish, sampleGap, settleError });
}

export function cycleKey(lane, cycle) {
  return `${lane}/${cycle}`;
}

export class TrialPlan {
  #snapshot;
  #feedback;

  constructor(input) {
    check(input && typeof input === 'object' && !Array.isArray(input), 'schema', '比较计划 应为对象');
    check(required.every(key => Object.hasOwn(input, key)), 'schema', '比较计划 字段不匹配');
    const knownOptional = new Set(clockErrorAliases);
    const isClockErrorKey = key => knownOptional.has(key) ||
      (/ns$/i.test(key) && /(error|uncertain|bias|skew)/i.test(key));
    for (const key of Object.keys(input)) {
      if (!required.includes(key) && !isClockErrorKey(key)) {
        throw new TrialError('schema', `比较计划 字段不匹配：${key}`);
      }
    }
    check(input.version === 1, 'schema', '计划版本未知');
    const campaign = key(input.campaign, '试验代号');
    this.tickHz = integer(input.tickHz, 1, 1_000_000_000, '计划时钟频率');
    this.maxDriftPpm = integer(input.maxDriftPpm, 0, 100000, '允许漂移');
    this.maxAnchorSpan = decimal(input.maxAnchorSpanNs, '最大相邻校时跨度');
    this.maxPhaseDelta = decimal(input.maxPhaseDeltaNs, '阶段时差');
    this.maxLevelDelta = integer(input.maxLevelDeltaMm, 0, 1000000, '水位差');
    const clockError = parseClockError(input);
    this.clockErrorNs = clockError.value;
    check(this.maxAnchorSpan > 0n, 'schema', '需指定正的最大校时跨度');
    const cycles = array(input.cycles, 1, 512, '计划周期').map(planCycle);
    cycles.sort((a, b) => a.lane - b.lane || a.cycle - b.cycle);
    const keys = cycles.map(row => cycleKey(row.lane, row.cycle));
    check(new Set(keys).size === keys.length, 'schema', '一个线别和周期组合只可出现一次');
    const feedback = planFeedback(input.feedback);
    this.envelope = planEnvelope(input.envelope);
    this.#feedback = new Map(stages.map(stage => [stage, new Set(feedback[stage])]));
    this.#snapshot = {
      version: 1, campaign, tickHz: this.tickHz, maxDriftPpm: this.maxDriftPpm,
      maxAnchorSpanNs: String(this.maxAnchorSpan), maxPhaseDeltaNs: String(this.maxPhaseDelta),
      maxLevelDeltaMm: this.maxLevelDelta, clockErrorNs: String(this.clockErrorNs),
      cycles, feedback, envelope: { ...input.envelope }
    };
    this.digest = sha256(stable(this.#snapshot));
    Object.freeze(this);
  }

  snapshot() {
    return structuredClone(this.#snapshot);
  }

  expected(stage, symbol) {
    return this.#feedback.get(stage)?.has(symbol) ?? false;
  }
}
