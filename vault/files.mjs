import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, openSync,
  readSync, unlinkSync, writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { check, sha256, TrialError } from '../contracts.mjs';

export function loadFile(path, limit) {
  const reference = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const initial = fstatSync(reference);
    check(initial.isFile() && initial.size > 0 && initial.size <= limit,
      'file-limit', '输入必须是大小合规且非空的普通文件');
    const bytes = Buffer.alloc(initial.size + 1);
    let received = 0;
    while (received < bytes.length) {
      const size = readSync(reference, bytes, received, bytes.length - received, null);
      if (!size) break;
      received += size;
    }
    const actual = fstatSync(reference);
    check(received === initial.size && initial.mtimeMs === actual.mtimeMs &&
      initial.ctimeMs === actual.ctimeMs, 'file-changed', '读取期间输入文件发生变化');
    return bytes.subarray(0, received);
  } finally {
    closeSync(reference);
  }
}

function retryExisting(target, bytes, maxBytes) {
  let prior;
  try {
    prior = loadFile(target, maxBytes);
  } catch (error) {
    throw new TrialError('archive-conflict', `现有文件无法确认为同一档案（${error.code}）`);
  }
  check(prior.equals(bytes), 'archive-conflict', '目标已有不同档案，不覆盖');
  return { state: 'duplicate', digest: sha256(bytes) };
}

export function archiveFile(path, bytes, maxBytes) {
  check(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= maxBytes,
    'proof-limit', '输出档案大小超限');
  const target = resolve(path);
  const temporary = join(dirname(target), `.lockscope-${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temporary, target);
    } catch (error) {
      if (error.code === 'EEXIST') {
        return retryExisting(target, bytes, maxBytes);
      }
      throw error;
    }
    return { state: 'created', digest: sha256(bytes) };
  } finally {
    unlinkSync(temporary);
  }
}
