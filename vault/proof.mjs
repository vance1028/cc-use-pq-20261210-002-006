import { check, hex, jsonBytes, sha256, stable } from '../contracts.mjs';
import { decodeCapture, captureLimits } from '../capture/frames.mjs';
import { elfLimit } from '../capture/elf-image.mjs';
import { TrialPlan } from '../trial/plan.mjs';
import { comparePair } from './paired-trial.mjs';

const headerTag = Buffer.from('LPR1');
const trailerSize = 32;
export const planLimit = 256 * 1024;
const reportLimit = 52 * 1024 * 1024;
const names = ['plan', 'baselineCapture', 'baselineElf', 'candidateCapture', 'candidateElf', 'report'];
const caps = [planLimit, captureLimits.bytes, elfLimit, captureLimits.bytes, elfLimit, reportLimit];
const headerSize = 8 + names.length * 4;
export const proofLimit = headerSize + trailerSize + caps.reduce((a, b) => a + b);

function digestCheck(bytes, expected) {
  if (expected !== undefined) {
    hex(expected, 64, '独立保存的证据摘要');
    check(sha256(bytes) === expected, 'proof-mismatch', '文件与独立保存的证据摘要不一致');
  }
}

function encodeProof(parts) {
  const header = Buffer.alloc(headerSize);
  headerTag.copy(header);
  header.writeUInt16LE(1, 4);
  header.writeUInt16LE(names.length, 6);
  const payload = names.map((name, index) => {
    const bytes = parts[name];
    check(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= caps[index], 'proof-limit',
      `档案字段 ${name} 超过大小上限`);
    header.writeUInt32LE(bytes.length, 8 + index * 4);
    return bytes;
  });
  const body = Buffer.concat([header, ...payload]);
  return Buffer.concat([body, Buffer.from(sha256(body), 'hex')]);
}

function decodeProof(bytes) {
  check(Buffer.isBuffer(bytes) && bytes.length > headerSize + trailerSize && bytes.length <= proofLimit,
    'invalid-proof', '档案文件大小无效');
  check(bytes.subarray(0, 4).equals(headerTag) &&
    bytes.readUInt16LE(4) === 1 && bytes.readUInt16LE(6) === names.length,
  'invalid-proof', '档案格式未知');
  const stop = bytes.length - trailerSize;
  check(sha256(bytes.subarray(0, stop)) === bytes.toString('hex', stop),
    'invalid-proof', '档案内部摘要不符');
  let begin = headerSize;
  const file = {};
  for (const [index, name] of names.entries()) {
    const size = bytes.readUInt32LE(8 + index * 4);
    check(size > 0 && size <= caps[index] && begin + size <= stop,
      'invalid-proof', `档案字段 ${name} 的长度无效`);
    file[name] = bytes.subarray(begin, begin + size);
    begin += size;
  }
  check(begin === stop, 'invalid-proof', '档案含多余数据');
  return file;
}

function runPair(parts) {
  return comparePair(jsonBytes(parts.plan, '试验计划'), parts.baselineCapture,
    parts.baselineElf, parts.candidateCapture, parts.candidateElf);
}

export function produceProof(planInput, baselineCapture, baselineElf, candidateCapture, candidateElf) {
  const plan = new TrialPlan(planInput);
  const parts = {
    plan: Buffer.from(stable(plan.snapshot())),
    baselineCapture, baselineElf, candidateCapture, candidateElf
  };
  const report = runPair(parts);
  const bytes = encodeProof({ ...parts, report: Buffer.from(stable(report)) });
  return { bytes, digest: sha256(bytes), report };
}

export function replayProof(bytes, expectedDigest) {
  digestCheck(bytes, expectedDigest);
  const parts = decodeProof(bytes);
  const freshlyComputed = runPair(parts);
  check(Buffer.from(stable(freshlyComputed)).equals(parts.report),
    'proof-report-mismatch', '档案保存的判定与独立重放不一致');
  return { digest: sha256(bytes), report: freshlyComputed };
}

export function inspectProof(bytes, expectedDigest) {
  digestCheck(bytes, expectedDigest);
  const parts = decodeProof(bytes);
  return {
    digest: sha256(bytes),
    plan: sha256(parts.plan),
    baseline: {
      build: decodeCapture(parts.baselineCapture).build,
      capture: sha256(parts.baselineCapture), elf: sha256(parts.baselineElf)
    },
    candidate: {
      build: decodeCapture(parts.candidateCapture).build,
      capture: sha256(parts.candidateCapture), elf: sha256(parts.candidateElf)
    }
  };
}
