#!/usr/bin/env node
// Minimum Node.js: 24.0.0. No packages or persistent state.
import { fileURLToPath } from 'node:url';

type PreservedJsonValue = null | boolean | string | number | RawJsonNumber | PreservedJsonValue[] | { [key: string]: PreservedJsonValue };
interface RawJsonNumber { readonly rawJSON: string; readonly [key: string]: PreservedJsonValue }
interface JsonCapabilities {
  rawJSON?: (source: string) => RawJsonNumber;
  isRawJSON?: (value: unknown) => value is RawJsonNumber;
  parse(text: string, reviver?: (key: string, value: PreservedJsonValue, context?: { source: string }) => PreservedJsonValue): PreservedJsonValue;
}
// The native parser guarantees JSON values. Its reviver substitutes only native
// raw-number wrappers, whose token is retained until native serialization.
const json: JsonCapabilities = JSON;
type IntegerRequest = { op: 'integer'; min: number; maxExclusive: number };
type BooleanRequest = { op: 'boolean' };
type ChoiceRequest<T> = { op: 'choice'; values: T[] };
type SampleRequest<T> = { op: 'sample'; values: T[]; count: number };
type ShuffleRequest<T> = { op: 'shuffle'; values: T[] };
type SamplingRequest = IntegerRequest | BooleanRequest | ChoiceRequest<PreservedJsonValue> | SampleRequest<PreservedJsonValue> | ShuffleRequest<PreservedJsonValue>;
type SamplingResult<T> = { op: 'integer'; value: number } | { op: 'boolean'; value: boolean } | { op: 'choice'; index: number; value: T } | { op: 'sample' | 'shuffle'; indices: number[]; values: T[] };
interface RandomIntSource { randomInt(max: number): number; randomInt(min: number, max: number): number }
const message = (error: unknown) => error instanceof Error ? error.message : undefined;
const field = (error: unknown, key: string): unknown => error !== null && typeof error === 'object' ? Reflect.get(error, key) : undefined;

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const helpCommand = `node ${quote(fileURLToPath(import.meta.url))} --help`;
const runtimeRemedy = 'Install supported Node.js with: brew install node@24 && export PATH="$(brew --prefix node@24)/bin:$PATH" (macOS), or nvm install 24 && nvm use 24 (Linux with nvm).';
const usage = `Usage: sample.mjs [--help | -h | --preflight] [--json]

Read one UTF-8 JSON object without a BOM from stdin, then output {"result":{...}} holding:
  integer: {"op":"integer","min":1,"maxExclusive":101} -> op, value
    Safe integer endpoints, min inclusive, maxExclusive exclusive.
    Require 0 < maxExclusive - min < 2^48.
  boolean: {"op":"boolean"} -> op, value
  choice:  {"op":"choice","values":["heads","tails"]} -> op, index, value
    Nonempty array, uniform original position, duplicates preserved.
  sample:  {"op":"sample","values":["A","B"],"count":2} -> op, indices, values
    Ordered sampling without replacement, safe integer count in 0..length.
  shuffle: {"op":"shuffle","values":["A","B"]} -> op, indices, values
    Uniform permutation. Empty and singleton arrays are valid.
Only the fields shown are accepted. Array entries may be any JSON values.
System cryptographic randomness via node:crypto randomInt. Node.js >=24.0.0.
--help or -h prints usage without reading stdin or checking the runtime.
--preflight checks runtime/crypto without reading stdin or drawing randomness.
--json selects JSON stderr diagnostics and the {"status":"ready",...} preflight line.
Normal success is always one {"result":{...}} JSON line. No automatic retries.
Exit: 0 success, 2 work not started (usage/input/runtime), 1 sampling failed.`;

function reject(code: string, condition: string, correction: string, status = 2): never {
  throw Object.assign(new Error(condition), { code, remedy: correction, status });
}
function invalid(code: string, condition: string, correction: string): never {
  reject(code, condition, `${correction} See: ${helpCommand}`);
}
function argumentsFor(argv: string[]) {
  const unknown = argv.find(arg => !['--help', '-h', '--preflight', '--json'].includes(arg));
  if (unknown !== undefined) invalid('usage_error', `Unknown argument: ${unknown}`, 'Remove the unknown argument.');
  const help = argv.includes('--help') || argv.includes('-h');
  if (new Set(argv).size !== argv.length || (argv.includes('--help') && argv.includes('-h')) || (help && argv.includes('--preflight'))) {
    invalid('usage_error', 'Duplicate flags or combined help and --preflight.', 'Use each flag once and select at most one mode.');
  }
  return { help, preflight: argv.includes('--preflight') };
}
async function prerequisites(): Promise<RandomIntSource> {
  if (Number(process.versions.node.split('.')[0]) < 24) {
    reject('node_version_unsupported', `Node.js 24.0.0 or newer is required, found ${process.versions.node}.`, runtimeRemedy);
  }
  try {
    const crypto = await import('node:crypto');
    if (typeof crypto.randomInt !== 'function') throw new Error('randomInt is not callable');
    return crypto;
  } catch (error) {
    reject('crypto_unavailable', `System cryptographic randomness is unavailable: ${message(error)}`, runtimeRemedy);
  }
}
// Preserve candidate numeric tokens, including values outside IEEE-754 precision/range.
// Operation arguments must denote exact safe integers before conversion to Number.
function exactInteger(value: unknown): number {
  // Older unsupported runtimes still validate input before the version diagnosis.
  if (typeof value === 'number') return value;
  if (typeof json.isRawJSON !== 'function' || !json.isRawJSON(value)) return NaN;
  const source = value.rawJSON;
  const number = Number(source);
  if (!Number.isSafeInteger(number)) return NaN;
  const match = source.match(/^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/);
  if (!match) return NaN;
  const [, sign = '', whole = '', fraction = '', exponent = '0'] = match;
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return number;
  // Scan once even when a long run of zeros ends in a nonzero digit.
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  const significant = digits.slice(0, end);
  const shift = BigInt(exponent) - BigInt(fraction.length) + BigInt(digits.length - significant.length);
  if (shift < 0n || shift > 16n || significant.length > 16) return NaN;
  return BigInt(sign + significant) * 10n ** shift === BigInt(number) ? number : NaN;
}
async function requestFromStdin(): Promise<SamplingRequest> {
  let text = '';
  try {
    // Leave a leading BOM in the text so JSON.parse still rejects it.
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    for await (const chunk of process.stdin) text += decoder.decode(chunk, { stream: true });
    text += decoder.decode();
  } catch (error) {
    if (field(error, 'code') === 'ERR_ENCODING_INVALID_ENCODED_DATA') {
      invalid('invalid_json', 'stdin is not valid UTF-8.', 'Encode the complete JSON request as UTF-8.');
    }
    invalid('input_read_failed', `Could not read stdin: ${message(error)}`, 'Provide the complete JSON request through readable stdin.');
  }
  if (!text.trim()) invalid('empty_input', 'stdin contains no JSON request.', 'Send one JSON object through stdin.');
  let request: PreservedJsonValue;
  try {
    request = json.parse(text, typeof json.rawJSON === 'function'
      ? (key, value, context) => typeof value === 'number' ? json.rawJSON!(context!.source) : value
      : undefined);
  }
  catch { invalid('invalid_json', 'stdin is not one complete JSON value.', 'Correct the JSON syntax and send exactly one object.'); }
  if (request === null || typeof request !== 'object' || Array.isArray(request) || typeof request.op !== 'string') {
    invalid('invalid_request', 'Expected an object with a string op.', 'Provide a JSON object with an op field.');
  }
  const fields: Record<string, string[]> = { integer: ['min', 'maxExclusive'], boolean: [], choice: ['values'], sample: ['values', 'count'], shuffle: ['values'] };
  if (!Object.hasOwn(fields, request.op)) invalid('unknown_operation', `Unknown operation: ${request.op}`, 'Use integer, boolean, choice, sample, or shuffle.');
  const operation = request.op;
  const unknown = Object.keys(request).find(key => key !== 'op' && !fields[operation]?.includes(key));
  if (unknown !== undefined) invalid('invalid_request', `Unknown field for ${request.op}: ${unknown}`, 'Remove or correct the unknown field.');
  if (request.op === 'integer') {
    const min = exactInteger(request.min);
    const maxExclusive = exactInteger(request.maxExclusive);
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(maxExclusive)
      || !(maxExclusive - min > 0 && maxExclusive - min < 2 ** 48)) {
      invalid('invalid_integer_range', 'Expected safe integer endpoints with 0 < maxExclusive - min < 2^48.', 'Correct min and maxExclusive to satisfy these bounds.');
    }
    return { op: 'integer', min, maxExclusive };
  } else if (request.op !== 'boolean') {
    if (!Array.isArray(request.values) || (request.op === 'choice' && request.values.length === 0)) {
      invalid('invalid_values', 'Expected a values array, nonempty for choice.', 'Supply values as an array, with at least one entry for choice.');
    }
    if (request.op === 'sample') {
      const count = exactInteger(request.count);
      if (!Number.isSafeInteger(count) || count < 0 || count > request.values.length) {
        invalid('invalid_count', 'Expected a safe integer count in 0..values.length.', 'Set count to an integer from zero through values.length.');
      }
      return { op: 'sample', values: request.values, count };
    }
    if (request.op === 'choice' || request.op === 'shuffle') return { op: request.op, values: request.values };
    throw new Error('Validated sampling operation is missing');
  }
  return { op: 'boolean' };
}
function sample(request: SamplingRequest, crypto: RandomIntSource): SamplingResult<PreservedJsonValue> {
  const { op } = request;
  if (op === 'integer') {
    const { min, maxExclusive } = request;
    return { op, value: maxExclusive - min === 1 ? min : crypto.randomInt(min, maxExclusive) };
  }
  if (op === 'boolean') return { op, value: crypto.randomInt(2) === 1 };
  const { values } = request;
  if (op === 'choice') {
    const index = values.length === 1 ? 0 : crypto.randomInt(values.length);
    return { op, index, value: values[index]! };
  }
  const indices = Array.from({ length: values.length }, (_, i) => i);
  if (op === 'sample') {
    const { count } = request;
    // Partial Fisher-Yates retains draw order and treats duplicate positions separately.
    for (let i = 0; i < count && i < indices.length - 1; i++) {
      const j = crypto.randomInt(i, indices.length);
      // Both indices are within the array bounds established above.
      [indices[i], indices[j]] = [indices[j]!, indices[i]!];
    }
    indices.length = count;
  } else {
    for (let i = indices.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      // Both indices are within the array bounds established above.
      [indices[i], indices[j]] = [indices[j]!, indices[i]!];
    }
  }
  return { op, indices, values: indices.map(i => values[i]!) };
}
async function main() {
  const argv = process.argv.slice(2);
  try {
    const mode = argumentsFor(argv);
    if (mode.help) { process.stdout.write(usage + '\n'); return; }
    const request = mode.preflight ? undefined : await requestFromStdin();
    const crypto = await prerequisites();
    if (mode.preflight) {
      process.stdout.write(argv.includes('--json')
        ? JSON.stringify({ status: 'ready', node: process.versions.node, crypto: 'available' }) + '\n'
        : `Preflight passed: Node.js ${process.versions.node}, crypto available.\n`);
      return;
    }
    // A request was read and validated before prerequisites on the normal path.
    let result;
    try { result = sample(request!, crypto); }
    catch (error) { reject('sampling_failed', `Sampling failed: ${message(error)}`, 'Stop and report this failure. Restore working system cryptographic randomness before a user-requested new draw.', 1); }
    process.stdout.write(JSON.stringify({ result }) + '\n');
  } catch (error) {
    const diagnostic = { code: field(error, 'code'), condition: message(error), remedy: field(error, 'remedy') };
    process.stderr.write(argv.includes('--json') ? JSON.stringify({ error: diagnostic }) + '\n'
      : `ERROR [${diagnostic.code}]: ${diagnostic.condition}\nRemedy: ${diagnostic.remedy}\n`);
    const status = field(error, 'status');
    process.exitCode = typeof status === 'number' ? status : 1;
  }
}
await main();
