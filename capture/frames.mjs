import { check, hex, integer, sha256 } from '../contracts.mjs';

export const captureLimits = Object.freeze({ records: 75000, bytes: 40 + 40 * 75000 });
const headerSize = 40;
const frameSize = 40;
const magic = Buffer.from('LSC1');
const sources = [null, 'sensor', 'firmware'];
const types = [null, 'sync', 'request', 'level', 'drive', 'settle', 'finish', 'loss'];
const bySource = new Map(sources.slice(1).map((name, i) => [name, i + 1]));
const byType = new Map(types.slice(1).map((name, i) => [name, i + 1]));
const control = new Set(['drive', 'settle', 'finish']);
const measurement = new Set(['request', 'level']);
const max64 = (1n << 64n) - 1n;

function wire(condition, message) {
  check(condition, 'invalid-capture', message);
}

function recordSemantics(record) {
  const { type, source, lane, cycle, argument, pc, reference } = record;
  wire(type && source, '记录类型或采集源未知');
  if (type === 'sync') {
    wire(lane === 0 && cycle === 0 && pc === 0n && argument === 0, '校时记录含有业务字段');
    return;
  }
  wire(reference === 0n, '仅校时记录可以提供实验时钟读数');
  if (type === 'loss') {
    wire(lane === 0 && cycle === 0 && pc === 0n && argument > 0, '丢失记录应说明丢失条数');
    return;
  }
  wire(lane > 0 && lane <= 32 && cycle > 0, '试验观测的线别或周期无效');
  if (control.has(type)) {
    wire(source === 'firmware' && pc > 0n, '执行反馈需要来自自有台架构建的程序地址');
  }
  if (measurement.has(type)) {
    wire(source === 'sensor' && pc === 0n, '传感器样本不应附带程序地址');
  }
  if (type === 'finish') {
    wire(argument === 0 || argument === 1, '结尾反馈使用已完成或已取消');
  } else if (type === 'drive' || type === 'settle') {
    wire(argument === 0, '阶段反馈没有数值载荷');
  }
}

export function decodeCapture(bytes) {
  wire(Buffer.isBuffer(bytes) && bytes.length >= headerSize && bytes.length <= captureLimits.bytes,
    '采集文件尺寸超出限制');
  wire(bytes.subarray(0, 4).equals(magic) && bytes.readUInt16LE(4) === 1, '不支持的采集格式');
  wire(bytes.readUInt16LE(6) === headerSize, '采集头尺寸无效');
  const count = bytes.readUInt32LE(32);
  const rate = bytes.readUInt32LE(28);
  wire(count > 0 && count <= captureLimits.records && bytes.length === headerSize + frameSize * count,
    '采集条数与文件长度不一致');
  wire(rate > 0 && rate <= 1_000_000_000 && bytes.readUInt32LE(36) === 0, '时钟或保留位无效');
  const build = bytes.toString('hex', 8, 28);
  wire(!/^0+$/.test(build), '采集缺少构建身份');

  const previous = new Map();
  const records = [];
  for (let position = headerSize; position < bytes.length; position += frameSize) {
    const record = {
      seq: bytes.readUInt32LE(position),
      source: sources[bytes[position + 4]],
      type: types[bytes[position + 5]],
      lane: bytes.readUInt16LE(position + 6),
      tick: bytes.readBigUInt64LE(position + 8),
      pc: bytes.readBigUInt64LE(position + 16),
      cycle: bytes.readUInt32LE(position + 24),
      argument: bytes.readInt32LE(position + 28),
      reference: bytes.readBigUInt64LE(position + 32)
    };
    wire(record.seq === records.length + 1, '采集序号中断，须使用丢失记录');
    recordSemantics(record);
    const prior = previous.get(record.source);
    wire(prior === undefined || record.tick > prior, '同一采集源的时钟逆行或重复');
    previous.set(record.source, record.tick);
    records.push(record);
  }
  return { build, rate, digest: sha256(bytes), records };
}

export function encodeCapture(buildId, rate, records) {
  hex(buildId, 40, '构建身份');
  integer(rate, 1, 1_000_000_000, '时钟频率');
  wire(records.length > 0 && records.length <= captureLimits.records, '采集条数超出限制');
  const bytes = Buffer.alloc(headerSize + records.length * frameSize);
  magic.copy(bytes);
  bytes.writeUInt16LE(1, 4);
  bytes.writeUInt16LE(headerSize, 6);
  Buffer.from(buildId, 'hex').copy(bytes, 8);
  bytes.writeUInt32LE(rate, 28);
  bytes.writeUInt32LE(records.length, 32);
  for (const [index, row] of records.entries()) {
    const offset = headerSize + index * frameSize;
    const source = bySource.get(row.source);
    const type = byType.get(row.type);
    wire(source && type, '记录类型或采集源未知');
    bytes.writeUInt32LE(index + 1, offset);
    bytes[offset + 4] = source;
    bytes[offset + 5] = type;
    bytes.writeUInt16LE(integer(row.lane ?? 0, 0, 32, '线别'), offset + 6);
    for (const [value, field] of [[row.tick, 8], [row.pc ?? 0n, 16], [row.reference ?? 0n, 32]]) {
      wire(typeof value === 'bigint' && value >= 0n && value <= max64, '时钟或地址超出范围');
      bytes.writeBigUInt64LE(value, offset + field);
    }
    bytes.writeUInt32LE(integer(row.cycle ?? 0, 0, 0xffffffff, '周期'), offset + 24);
    bytes.writeInt32LE(integer(row.argument ?? 0, -0x80000000, 0x7fffffff, '参数'), offset + 28);
  }
  decodeCapture(bytes);
  return bytes;
}
