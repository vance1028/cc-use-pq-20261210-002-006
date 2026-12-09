import { array, check, decimal, integer, key, shape, sha256, stable } from '../contracts.mjs';

const stages = ['drive', 'settle', 'finish'];
const required = [
  'version', 'campaign', 'tickHz', 'maxDriftPpm', 'maxAnchorSpanNs',
  'maxPhaseDeltaNs', 'maxLevelDeltaMm', 'cycles', 'feedback', 'envelope'
];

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
    shape(input, required, '比较计划');
    check(input.version === 1, 'schema', '计划版本未知');
    const campaign = key(input.campaign, '试验代号');
    this.tickHz = integer(input.tickHz, 1, 1_000_000_000, '计划时钟频率');
    this.maxDriftPpm = integer(input.maxDriftPpm, 0, 100000, '允许漂移');
    this.maxAnchorSpan = decimal(input.maxAnchorSpanNs, '最大相邻校时跨度');
    this.maxPhaseDelta = decimal(input.maxPhaseDeltaNs, '阶段时差');
    this.maxLevelDelta = integer(input.maxLevelDeltaMm, 0, 1000000, '水位差');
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
      maxLevelDeltaMm: this.maxLevelDelta, cycles, feedback, envelope: { ...input.envelope }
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
