import { pipelinesPrecheck } from '../jobs/pipelines/precheck.js';
import type { PrecheckTable } from './types.js';

export const PRECHECKS: PrecheckTable = { pipelines: pipelinesPrecheck };
