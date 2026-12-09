import { createHash } from 'node:crypto';

export class TrialError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TrialError';
    this.code = code;
  }
}

export function check(condition, code, message) {
  if (!condition) {
    throw new TrialError(code, message);
  }
}

export function shape(value, allowed, path) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'schema', `${path} 应为对象`);
  check(Object.keys(value).length === allowed.length &&
    allowed.every(key => Object.hasOwn(value, key)), 'schema', `${path} 字段不匹配`);
  return value;
}

export function array(value, min, max, path) {
  check(Array.isArray(value) && value.length >= min && value.length <= max,
    'schema', `${path} 应有 ${min} 至 ${max} 项`);
  return value;
}

export function integer(value, min, max, path) {
  check(Number.isSafeInteger(value) && value >= min && value <= max,
    'schema', `${path} 超出整数范围 ${min} 至 ${max}`);
  return value;
}

export function key(value, path) {
  check(typeof value === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(value),
    'schema', `${path} 应为标识符`);
  return value;
}

export function decimal(value, path, max = 9007199254740991n) {
  check(typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value),
    'schema', `${path} 应为非负整数的十进制文本`);
  const number = BigInt(value);
  check(number <= max, 'schema', `${path} 超出可用范围`);
  return number;
}

export function asHex(value) {
  return `0x${value.toString(16)}`;
}

export function hex(value, digits, path) {
  check(typeof value === 'string' && value.length === digits && /^[0-9a-f]+$/.test(value),
    'schema', `${path} 应为 ${digits} 位小写十六进制`);
  return value;
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function stable(value) {
  if (Array.isArray(value)) {
    return '[' + value.map(stable).join(',') + ']';
  }
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(name =>
      JSON.stringify(name) + ':' + stable(value[name])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function jsonBytes(bytes, path) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new TrialError('invalid-json', `${path} 必须是 UTF-8 JSON`);
  }
}

export function difference(value, target) {
  return value >= target ? value - target : target - value;
}
