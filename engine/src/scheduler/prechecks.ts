import { mrCommentsPrecheck } from '../jobs/mr-comments/precheck.js';
import { pipelinesPrecheck } from '../jobs/pipelines/precheck.js';
import { rebasesPrecheck } from '../jobs/rebases/precheck.js';
import { reviewsPrecheck } from '../jobs/reviews/precheck.js';
import type { PrecheckTable } from './types.js';

export const PRECHECKS: PrecheckTable = {
  pipelines: pipelinesPrecheck,
  reviews: reviewsPrecheck,
  'mr-comments': mrCommentsPrecheck,
  rebases: rebasesPrecheck,
};
