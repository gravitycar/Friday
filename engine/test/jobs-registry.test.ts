import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadSchema } from '../src/api/schema.js';
import {
  allowedPlaceholders,
  COMMON_PLACEHOLDERS,
  editableFields,
  isJobKey,
  JOB_KEYS,
  JOB_REGISTRY,
  jobDefinition,
  type OptionSpec,
} from '../src/jobs/registry.js';

const defs = loadSchema()['definitions'] as Record<string, { enum: string[] }>;
const ACTIONS = defs['OutwardAction']?.enum ?? [];
const NAME_RE = /^[a-z][a-z0-9_]*$/;

function validAgainst(spec: OptionSpec, v: unknown): boolean {
  return spec.type === 'enum'
    ? typeof v === 'string' && spec.values.includes(v)
    : typeof v === 'number' && Number.isInteger(v) && v >= spec.min && v <= spec.max;
}

describe('job registry', () => {
  it('lists the same keys, in the same order, as the contract', () => {
    assert.deepEqual([...JOB_KEYS], defs['JobKey']?.enum);
    assert.deepEqual(Object.keys(JOB_REGISTRY), [...JOB_KEYS]);
  });

  it('keys each entry by its own key', () => {
    for (const key of JOB_KEYS) assert.equal(jobDefinition(key).key, key);
    assert.ok(isJobKey('reviews'));
    assert.ok(!isJobKey('quick-wins'));
  });

  it('marks only ad-hoc as unscheduled and without a precheck', () => {
    for (const key of JOB_KEYS) {
      const d = jobDefinition(key);
      assert.equal(d.scheduled, key !== 'ad-hoc');
      assert.equal(d.precheck === null, key === 'ad-hoc');
    }
  });

  it('gives ad-hoc every contract action on both hosts with the right profiles', () => {
    const d = jobDefinition('ad-hoc');
    assert.deepEqual([...d.outwardActions].sort(), [...ACTIONS].sort());
    assert.equal(ACTIONS.length, 9);
    assert.equal(d.hosts.mac?.profile, 'mac-reader');
    assert.equal(d.hosts.bartleby?.profile, 'bartleby-builder');
  });

  it('lists only contract actions and none that merge, approve or close', () => {
    for (const key of JOB_KEYS) {
      for (const a of jobDefinition(key).outwardActions) {
        assert.ok(ACTIONS.includes(a), a);
        assert.doesNotMatch(a, /merge(?!_request)|approve|close/);
      }
    }
  });

  it('allows a force push only for rebases and ad-hoc', () => {
    const withForce = JOB_KEYS.filter((k) => jobDefinition(k).outwardActions.includes('force_push_branch'));
    assert.deepEqual(withForce, ['rebases', 'ad-hoc']);
  });

  it('uses the profile each job needs on each host', () => {
    assert.deepEqual(Object.keys(jobDefinition('reviews').hosts), ['mac']);
    assert.deepEqual(Object.keys(jobDefinition('pipelines').hosts), ['mac']);
    assert.deepEqual(Object.keys(jobDefinition('rebases').hosts), ['bartleby']);
    assert.equal(jobDefinition('mr-comments').hosts.bartleby?.profile, 'bartleby-builder');
    assert.equal(jobDefinition('rebases').defaultHost, 'bartleby');
  });

  it('has no wildcard or query characters in any command line token', () => {
    for (const key of JOB_KEYS) {
      for (const spec of Object.values(jobDefinition(key).hosts)) {
        for (const line of spec.commandLines) {
          for (const token of line) assert.doesNotMatch(token, /[*?]/);
        }
      }
    }
  });

  it('uses well-formed placeholder names without clashes', () => {
    for (const key of JOB_KEYS) {
      const d = jobDefinition(key);
      const names = [
        ...COMMON_PLACEHOLDERS.map((p) => p.name),
        ...d.placeholders.map((p) => p.name),
        ...Object.keys(d.options),
      ];
      for (const n of names) assert.match(n, NAME_RE);
      assert.equal(new Set(names).size, names.length, key);
      assert.deepEqual(allowedPlaceholders(d), new Set(names));
    }
  });

  it('carries job_dir as a common placeholder', () => {
    assert.ok(COMMON_PLACEHOLDERS.some((p) => p.name === 'job_dir'));
  });

  it('keeps every option default inside its own spec', () => {
    for (const key of JOB_KEYS) {
      for (const [name, spec] of Object.entries(jobDefinition(key).options)) {
        assert.ok(validAgainst(spec, spec.default), `${key}.${name}`);
      }
    }
    assert.deepEqual(jobDefinition('pipelines').options['retry_limit'], {
      type: 'integer',
      min: 0,
      max: 2,
      default: 2,
    });
  });

  it('offers schedule fields only for scheduled jobs', () => {
    assert.deepEqual(editableFields(jobDefinition('reviews')), [
      'enabled',
      'mode',
      'schedule',
      'timezone',
      'model',
      'budget_usd',
    ]);
    assert.deepEqual(editableFields(jobDefinition('ad-hoc')), ['mode', 'model', 'budget_usd']);
  });
});
