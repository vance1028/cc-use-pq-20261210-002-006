import { asHex, check, sha256 } from '../contracts.mjs';

export const elfLimit = 8 * 1024 * 1024;
const PT_LOAD = 1;
const PT_NOTE = 4;
const SHT_SYMTAB = 2;
const SHT_STRTAB = 3;
const SHF_EXECINSTR = 4n;
const supportedMachines = new Map([[62, 'x86_64'], [183, 'aarch64']]);

function valid(condition, message) {
  check(condition, 'invalid-elf', message);
}

function bytesAt(buffer, offset, size, path) {
  valid(offset >= 0n && size >= 0n && offset + size <= BigInt(buffer.length),
    `${path} 越过 ELF 文件边界`);
  return buffer.subarray(Number(offset), Number(offset + size));
}

function table(buffer, offset, count, entrySize, expectedSize, name) {
  valid(entrySize === expectedSize && count <= 8192, `${name} 的数量或条目大小无效`);
  return bytesAt(buffer, offset, BigInt(count * entrySize), name);
}

function parseSegments(buffer) {
  const count = buffer.readUInt16LE(56);
  const entries = table(buffer, buffer.readBigUInt64LE(32), count, buffer.readUInt16LE(54), 56, '程序头');
  const segments = [];
  for (let index = 0; index < count; index += 1) {
    const offset = index * 56;
    segments.push({
      type: entries.readUInt32LE(offset),
      flags: entries.readUInt32LE(offset + 4),
      offset: entries.readBigUInt64LE(offset + 8),
      begin: entries.readBigUInt64LE(offset + 16),
      fileSize: entries.readBigUInt64LE(offset + 32),
      memSize: entries.readBigUInt64LE(offset + 40)
    });
  }
  return segments;
}

function aligned(size) {
  return Math.ceil(size / 4) * 4;
}

function readBuildId(buffer, segments) {
  const ids = new Set();
  for (const segment of segments.filter(item => item.type === PT_NOTE)) {
    const notes = bytesAt(buffer, segment.offset, segment.fileSize, 'ELF 备注');
    let index = 0;
    while (index < notes.length) {
      valid(index + 12 <= notes.length, 'ELF 备注头截断');
      const nameLength = notes.readUInt32LE(index);
      const descLength = notes.readUInt32LE(index + 4);
      const type = notes.readUInt32LE(index + 8);
      const nameStart = index + 12;
      const description = nameStart + aligned(nameLength);
      const end = description + aligned(descLength);
      valid(end <= notes.length, 'ELF 备注正文截断');
      const name = notes.subarray(nameStart, nameStart + nameLength);
      if (type === 3 && name.equals(Buffer.from('GNU\0'))) {
        valid(descLength === 20, '试验采集要求 20 字节 GNU 构建 ID');
        ids.add(notes.toString('hex', description, description + descLength));
      }
      index = end;
    }
  }
  valid(ids.size === 1, '需要唯一的 GNU 构建 ID');
  return [...ids][0];
}

function parseSections(buffer) {
  const count = buffer.readUInt16LE(60);
  const entries = table(buffer, buffer.readBigUInt64LE(40), count, buffer.readUInt16LE(58), 64, '节区表');
  const sections = [];
  for (let index = 0; index < count; index += 1) {
    const offset = index * 64;
    sections.push({
      type: entries.readUInt32LE(offset + 4),
      flags: entries.readBigUInt64LE(offset + 8),
      addr: entries.readBigUInt64LE(offset + 16),
      offset: entries.readBigUInt64LE(offset + 24),
      size: entries.readBigUInt64LE(offset + 32),
      link: entries.readUInt32LE(offset + 40),
      entrySize: entries.readBigUInt64LE(offset + 56)
    });
  }
  return sections;
}

function stringAt(pool, index) {
  valid(index < pool.length, '符号名称缺少字符串表条目');
  const end = pool.indexOf(0, index);
  valid(end >= index, '符号名没有结尾');
  return pool.toString('utf8', index, end);
}

function parseFunctions(buffer, sections, exec) {
  const all = [];
  for (const section of sections.filter(item => item.type === SHT_SYMTAB)) {
    const strings = sections[section.link];
    valid(strings?.type === SHT_STRTAB && section.entrySize === 24n && section.size % 24n === 0n,
      '符号表缺少有效的布局或字符串表');
    const symbols = bytesAt(buffer, section.offset, section.size, '符号表');
    const pool = bytesAt(buffer, strings.offset, strings.size, '符号字符串表');
    for (let index = 0; index < symbols.length; index += 24) {
      const info = symbols[index + 4];
      const sectionIndex = symbols.readUInt16LE(index + 6);
      const owner = sections[sectionIndex];
      if ((info & 15) !== 2 || !owner || sectionIndex === 0 || !(owner.flags & SHF_EXECINSTR)) {
        continue;
      }
      const size = symbols.readBigUInt64LE(index + 16);
      const nameOffset = symbols.readUInt32LE(index);
      valid(nameOffset < pool.length, '函数符号名称超出字符串表');
      if (pool.toString('ascii', nameOffset, nameOffset + 3) !== 'ls_') {
        continue;
      }
      const name = stringAt(pool.subarray(0, nameOffset + 48), nameOffset);
      if (!size || !/^ls_[a-z][a-z0-9_]{0,45}$/.test(name)) {
        continue;
      }
      const begin = symbols.readBigUInt64LE(index + 8);
      const end = begin + size;
      valid(owner.addr <= begin && end <= owner.addr + owner.size &&
        exec.some(range => range.begin <= begin && end <= range.end),
      `台架符号 ${name} 不在声明的可执行范围`);
      all.push({ name, begin, end });
    }
  }
  all.sort((a, b) => a.begin < b.begin ? -1 : a.begin > b.begin ? 1 : 0);
  for (let index = 1; index < all.length; index += 1) {
    valid(all[index - 1].end <= all[index].begin, '两个受审核的台架符号覆盖同一地址');
  }
  return all;
}

export class BenchImage {
  #functions;
  #exec;

  constructor(buffer) {
    valid(Buffer.isBuffer(buffer) && buffer.length >= 64 && buffer.length <= elfLimit, 'ELF 文件大小无效');
    valid(buffer.subarray(0, 7).equals(Buffer.from([0x7f, 69, 76, 70, 2, 1, 1])),
      '要求小端 ELF64 构建');
    const machine = supportedMachines.get(buffer.readUInt16LE(18));
    valid(buffer.readUInt16LE(16) === 3 && machine &&
      buffer.readUInt32LE(20) === 1 && buffer.readUInt16LE(52) === 64, '需要受支持的 PIE 台架构建');
    const segments = parseSegments(buffer);
    this.#exec = segments.filter(item => item.type === PT_LOAD && (item.flags & 1)).map(item => {
      valid(item.fileSize <= item.memSize && item.fileSize > 0n, '可执行段文件范围无效');
      bytesAt(buffer, item.offset, item.fileSize, '可执行段');
      return { begin: item.begin, end: item.begin + item.fileSize };
    });
    valid(this.#exec.length > 0, '缺少可执行代码段');
    this.buildId = readBuildId(buffer, segments);
    this.machine = machine;
    this.digest = sha256(buffer);
    this.#functions = parseFunctions(buffer, parseSections(buffer), this.#exec);
  }

  identify(pc) {
    const address = asHex(pc);
    if (!this.#exec.some(range => range.begin <= pc && pc < range.end)) {
      return { address, name: null, state: 'outside-image' };
    }
    let low = 0;
    let high = this.#functions.length;
    while (low < high) {
      const center = Math.floor((high + low) / 2);
      if (this.#functions[center].begin <= pc) low = center + 1;
      else high = center;
    }
    const item = this.#functions[low - 1];
    if (!item || item.end <= pc) {
      return { address, name: null, state: 'unresolved-symbol' };
    }
    return { address, name: item.name, state: 'resolved', displacement: asHex(pc - item.begin) };
  }

  describe() {
    return {
      build: this.buildId,
      machine: this.machine,
      digest: this.digest,
      functions: this.#functions.map(fn =>
        ({ name: fn.name, begin: asHex(fn.begin), end: asHex(fn.end) }))
    };
  }
}
