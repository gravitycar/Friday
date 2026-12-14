import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';
import { METHOD_DEFS, METHODS, type ApiRequest, type ApiResponse, type MethodName, type ResultOf } from './contract.js';
import { loadSchema } from './schema.js';

export type ViolationCode = 'bad_request' | 'unsupported_version' | 'unknown_method';

export class ContractViolation extends Error {
  constructor(
    readonly code: ViolationCode,
    readonly rid: string | null,
    readonly field: string | null,
    message: string,
  ) {
    super(message);
  }
}

let ajv: Ajv | undefined;
const compiled = new Map<string, ValidateFunction>();

function validator(definition: string): ValidateFunction {
  const cached = compiled.get(definition);
  if (cached) return cached;
  if (!ajv) {
    ajv = new Ajv({ strict: true, allErrors: false });
    ajv.addSchema(loadSchema(), 'friday-api');
  }
  const fn = ajv.getSchema(`friday-api#/definitions/${definition}`);
  if (!fn) throw new Error(`The API contract has no definition named ${definition}`);
  compiled.set(definition, fn);
  return fn;
}

export function compileAllDefinitions(): string[] {
  const names = Object.keys(loadSchema()['definitions'] as Record<string, unknown>);
  names.forEach((name) => validator(name));
  return names;
}

function describeError(e: ErrorObject | undefined): { field: string | null; text: string } {
  if (!e) return { field: null, text: 'does not match the contract' };
  const missing = e.keyword === 'required' ? (e.params as { missingProperty: string }).missingProperty : undefined;
  const additional =
    e.keyword === 'additionalProperties' ? (e.params as { additionalProperty: string }).additionalProperty : undefined;
  const extra = missing ?? additional;
  const field = extra !== undefined ? `${e.instancePath}/${extra}` : e.instancePath === '' ? null : e.instancePath;
  const where = field ?? 'message';
  const text =
    missing !== undefined
      ? `${where} is required`
      : additional !== undefined
        ? `${where} is not allowed`
        : `${where} ${e.message ?? 'is invalid'}`;
  return { field, text };
}

function violation(code: ViolationCode, rid: string | null, fn: ValidateFunction, prefix?: string): ContractViolation {
  const { field, text } = describeError(fn.errors?.[0]);
  return new ContractViolation(code, rid, field, prefix ? `${prefix}: ${text}` : text);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseRequest(line: string): ApiRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new ContractViolation('bad_request', null, null, 'The message is not valid JSON.');
  }
  if (!isRecord(parsed)) {
    throw new ContractViolation('bad_request', null, null, 'The message must be a JSON object.');
  }
  const rid = typeof parsed['rid'] === 'string' ? parsed['rid'] : null;
  if (parsed['v'] !== 1) {
    throw new ContractViolation('unsupported_version', rid, null, 'This engine speaks version 1 only.');
  }
  const envelope = validator('RequestEnvelope');
  if (!envelope(parsed)) throw violation('bad_request', rid, envelope);
  const method = parsed['method'] as string;
  if (!(METHODS as string[]).includes(method)) {
    throw new ContractViolation('unknown_method', rid, null, `No such method: ${method}.`);
  }
  if (parsed['binding'] !== undefined && !method.startsWith('mcp.')) {
    throw new ContractViolation('bad_request', rid, '/binding', '/binding is not allowed');
  }
  const params = validator(METHOD_DEFS[method as MethodName].params);
  if (!params(parsed['params'])) {
    throw violation('bad_request', rid, params);
  }
  return parsed as unknown as ApiRequest;
}

export function checkResult<M extends MethodName>(method: M, result: unknown): ResultOf<M> {
  const fn = validator(METHOD_DEFS[method].result);
  if (!fn(result)) throw violation('bad_request', null, fn, `Result of ${method}`);
  return result as ResultOf<M>;
}

export function parseResponse(line: string, method: MethodName): ApiResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new ContractViolation('bad_request', null, null, 'The response is not valid JSON.');
  }
  const envelope = validator('ApiResponse');
  if (!envelope(parsed)) throw violation('bad_request', null, envelope, 'Response');
  const response = parsed as ApiResponse;
  if (response.ok) checkResult(method, response.result);
  return response;
}

export function violationResponse(v: ContractViolation): ApiResponse {
  return { v: 1, rid: v.rid, ok: false, error: { code: v.code, message: v.message, field: v.field } };
}
