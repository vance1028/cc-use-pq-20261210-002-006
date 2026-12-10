import { BenchImage, elfLimit } from '../capture/elf-image.mjs';
import { normalizeRecording, recordingLimit } from '../capture/recorder.mjs';
import { summarizeReport } from '../vault/summary.mjs';
import { captureLimits } from '../capture/frames.mjs';
import { check, decimal, integer, jsonBytes, TrialError } from '../contracts.mjs';
import { reviewWindow } from '../trial/window.mjs';
import { explain } from '../vault/paired-trial.mjs';
import { archiveFile, loadFile } from '../vault/files.mjs';
import { inspectProof, planLimit, produceProof, proofLimit, replayProof } from '../vault/proof.mjs';

function loadCapture(path) {
  return loadFile(path, captureLimits.bytes);
}

function loadImage(path) {
  return loadFile(path, elfLimit);
}

function runCompare([config, captureA, imageA, captureB, imageB, out]) {
  const plan = jsonBytes(loadFile(config, planLimit), '试验计划');
  const trial = produceProof(plan, loadCapture(captureA), loadImage(imageA),
    loadCapture(captureB), loadImage(imageB));
  const save = archiveFile(out, trial.bytes, proofLimit);
  return { campaign: trial.report.campaign, clockErrorNs: trial.report.clockErrorNs,
    ...save, decision: trial.report.decision,
    envelope: trial.report.envelope, lanes: trial.report.lanes };
}

function runVerify([file, expected]) {
  const { digest, report } = replayProof(loadFile(file, proofLimit), expected);
  return { digest, campaign: report.campaign, clockErrorNs: report.clockErrorNs,
    decision: report.decision, envelope: report.envelope, lanes: report.lanes, verified: true };
}

function runExplain([file, expected, side, input]) {
  check(/^[0-9]{1,5}$/.test(input), 'usage', '记录序号须为正整数');
  const seq = integer(Number(input), 1, captureLimits.records, '记录序号');
  const { report } = replayProof(loadFile(file, proofLimit), expected);
  return explain(report, side, seq);
}

function signedTime(input, name) {
  if (input.startsWith('-')) {
    return -decimal(input.slice(1), name);
  }
  return decimal(input, name);
}

function runWindow([file, expected, lane, cycle, first, last, tolerance]) {
  const { digest, report } = replayProof(loadFile(file, proofLimit), expected);
  const result = reviewWindow(report, integer(Number(lane), 1, 32, '线别'),
    integer(Number(cycle), 1, 0xffffffff, '周期'),
    signedTime(first, '窗口起点'), signedTime(last, '窗口结束'), decimal(tolerance, '容差'));
  return { digest, ...result };
}

function runRecord([input, file, rate, destination]) {
  check(/^[0-9]{1,10}$/.test(rate), 'usage', '采集频率应为十进制整数');
  const hz = integer(Number(rate), 1, 1_000_000_000, '采集频率');
  const { bytes, summary } = normalizeRecording(loadFile(input, recordingLimit), loadImage(file), hz);
  return { ...archiveFile(destination, bytes, captureLimits.bytes), ...summary };
}

function runSummary([file, expected, lane]) {
  const { digest, report } = replayProof(loadFile(file, proofLimit), expected);
  const chosen = lane === 'all' ? null : integer(Number(lane), 1, 32, '试验线');
  return { digest, ...summarizeReport(report, chosen) };
}

const strategies = new Map([
  ['record', {
    command: 'record <原始记录文本> <ELF> <采集频率Hz> <输出采集>',
    arity: 4,
    run: runRecord
  }],
  ['summary', {
    command: 'summary <档案> <外部摘要> <线别|all>',
    arity: 3,
    run: runSummary
  }],
  ['window', {
    command: 'window <档案> <外部摘要> <线别> <周期> <相对起点ns> <相对终点ns> <并排容差ns>',
    arity: 7,
    run: runWindow
  }],
  ['image', {
    command: 'image <ELF>',
    arity: 1,
    run: ([file]) => new BenchImage(loadImage(file)).describe()
  }],
  ['compare', {
    command: 'compare <计划> <基准采集> <基准ELF> <候选采集> <候选ELF> <输出档案>',
    arity: 6,
    run: runCompare
  }],
  ['verify', {
    command: 'verify <档案> <外部摘要>',
    arity: 2,
    run: runVerify
  }],
  ['manifest', {
    command: 'manifest <档案> <外部摘要>',
    arity: 2,
    run: ([file, expected]) => inspectProof(loadFile(file, proofLimit), expected)
  }],
  ['explain', {
    command: 'explain <档案> <外部摘要> <baseline|candidate> <序号>',
    arity: 4,
    run: runExplain
  }]
]);

function usage() {
  return [...strategies.values()].map(x => 'node bin/lockscope.mjs ' + x.command).join('\n');
}

function run([name, ...args]) {
  if (name === '--help' && !args.length) {
    console.log(usage());
    return;
  }
  const route = strategies.get(name);
  check(route && route.arity === args.length, 'usage', usage());
  console.log(JSON.stringify(route.run(args), null, 2));
}

try {
  run(process.argv.slice(2));
} catch (error) {
  const code = error instanceof TrialError ? error.code : error.code === 'ENOENT' ? 'file-not-found' : 'io-error';
  console.error(JSON.stringify({ error: code, message: error.message }));
  process.exitCode = code === 'usage' ? 2 : 1;
}
