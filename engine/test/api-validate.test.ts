import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkResult, ContractViolation, parseRequest, violationResponse } from '../src/api/validate.js';

function violation(line: object | string): ContractViolation {
  try {
    parseRequest(typeof line === 'string' ? line : JSON.stringify(line));
  } catch (e) {
    assert.ok(e instanceof ContractViolation, String(e));
    return e;
  }
  throw new Error('expected a violation');
}

const req = (method: string, params?: unknown) => ({
  v: 1,
  rid: 'a',
  method,
  ...(params === undefined ? {} : { params }),
});

describe('request validation', () => {
  it('checks the version before the method', () => {
    const v = violation({ v: 2, rid: 'a', method: 'nope', params: {} });
    assert.equal(v.code, 'unsupported_version');
    assert.equal(v.rid, 'a');
  });

  it('refuses an unknown method', () => {
    assert.equal(violation(req('tasks.merge', {})).code, 'unknown_method');
  });

  it('refuses text that is not JSON, with no rid', () => {
    const v = violation('{nope');
    assert.equal(v.code, 'bad_request');
    assert.equal(v.rid, null);
  });

  it('refuses a message with no params', () => {
    const v = violation(req('engine.status'));
    assert.equal(v.code, 'bad_request');
    assert.equal(v.field, '/params');
  });

  it('refuses an extra param and names it', () => {
    const v = violation(req('tasks.get', { task: 'tk_pl4nqcxr7mzk3fwa', force: true }));
    assert.equal(v.code, 'bad_request');
    assert.equal(v.field, '/force');
  });

  it('refuses a malformed handle', () => {
    const v = violation(req('tasks.get', { task: 'tk_ABC' }));
    assert.equal(v.field, '/task');
  });

  it('refuses a job field outside the six editable ones', () => {
    assert.equal(violation(req('jobs.setField', { job: 'reviews', field: 'profile', value: 'x' })).code, 'bad_request');
  });

  it('refuses a value of the wrong type', () => {
    assert.equal(
      violation(req('jobs.setField', { job: 'reviews', field: 'budget_usd', value: '5' })).code,
      'bad_request',
    );
  });

  it('refuses a run limit for Bartleby', () => {
    assert.equal(violation(req('settings.set', { field: 'run_limit_bartleby', value: 2 })).code, 'bad_request');
  });

  it('accepts a valid request', () => {
    assert.equal(parseRequest(JSON.stringify(req('tasks.needsMe', {}))).method, 'tasks.needsMe');
  });

  it('names the missing field when a result is off contract', () => {
    assert.throws(
      () => checkResult('engine.status', { state: 'running' }),
      (e: unknown) => e instanceof ContractViolation && e.message.includes('required'),
    );
  });

  it('turns a violation into an error response that keeps the rid', () => {
    const response = violationResponse(violation({ v: 2, rid: 'a', method: 'x', params: {} }));
    assert.deepEqual(response, {
      v: 1,
      rid: 'a',
      ok: false,
      error: { code: 'unsupported_version', message: 'This engine speaks version 1 only.', field: null },
    });
  });
});
