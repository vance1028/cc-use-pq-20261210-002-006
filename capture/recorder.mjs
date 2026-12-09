import { check, decimal, integer } from '../contracts.mjs';
import { captureLimits, encodeCapture } from './frames.mjs';
import { BenchImage } from './elf-image.mjs';

const sourceNames = new Map([['1', 'sensor'], ['2', 'firmware']]);
const knownTypes = new Set(['sync', 'request', 'level', 'drive', 'settle', 'finish', 'loss']);
const limit64 = (1n << 64n) - 1n;
export const recordingLimit = 12 * 1024 * 1024;

function decodeText(file) {
  check(Buffer.isBuffer(file) && file.length > 0 && file.length <= recordingLimit,
    'recording-size', '采集文本为空或超过大小上限');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(file);
  } catch {
    check(false, 'invalid-recording', '采集文本不是 UTF-8');
  }
}

function parseIntField(value, name, min, max) {
  check(/^-?(0|[1-9][0-9]{0,9})$/.test(value), 'invalid-recording', `采集字段 ${name} 应是十进制整数`);
  return integer(Number(value), min, max, name);
}

function recordFrom(line, seq) {
  check(line.length <= 160, 'invalid-recording', `第 ${seq} 条采集文本过长`);
  const columns = line.split(' ');
  check(columns.length === 8, 'invalid-recording', `第 ${seq} 条采集文本应有八列`);
  const [code, type, lane, cycle, tick, pc, argument, reference] = columns;
  const source = sourceNames.get(code);
  check(source && knownTypes.has(type), 'invalid-recording', `第 ${seq} 条采集文本来源或类型无效`);
  return {
    source,
    type,
    lane: parseIntField(lane, '线别', 0, 32),
    cycle: parseIntField(cycle, '周期', 0, 0xffffffff),
    tick: decimal(tick, '原始时钟', limit64),
    pc: decimal(pc, '程序地址', limit64),
    argument: parseIntField(argument, '载荷', -0x80000000, 0x7fffffff),
    reference: decimal(reference, '实验时钟', limit64)
  };
}

function parsedRecording(text) {
  const rows = text.split(/\r?\n/);
  if (rows.at(-1) === '') rows.pop();
  check(rows.length > 0 && rows.length <= captureLimits.records, 'recording-size',
    '采集文本中的记录数量不合规');
  return rows.map((row, i) => recordFrom(row, i + 1));
}

export function normalizeRecording(file, imageBytes, hz) {
  const image = new BenchImage(imageBytes);
  const records = parsedRecording(decodeText(file));
  const fieldCounts = { sensor: 0, firmware: 0, unresolved: 0 };
  const warnings = [];
  for (const [index, row] of records.entries()) {
    fieldCounts[row.source] += 1;
    if (row.pc && row.source === 'firmware') {
      const origin = image.identify(row.pc);
      if (origin.state !== 'resolved') {
        fieldCounts.unresolved += 1;
        if (warnings.length < 32) {
          warnings.push({ seq: index + 1, reason: origin.state, address: origin.address });
        }
      }
    }
  }
  const bytes = encodeCapture(image.buildId, hz, records);
  return {
    bytes,
    summary: {
      build: image.buildId, image: image.digest, rate: hz, records: records.length,
      bySource: { sensor: fieldCounts.sensor, firmware: fieldCounts.firmware },
      unresolved: fieldCounts.unresolved,
      examples: warnings
    }
  };
}
