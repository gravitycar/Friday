import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { schemaPath } from '../src/api/schema.js';
import { renderContractTypes } from './api-codegen.js';

const target = fileURLToPath(new URL('../../src/api/generated/contract-types.ts', import.meta.url));
await fs.mkdir(path.dirname(target), { recursive: true });
await fs.writeFile(target, await renderContractTypes(schemaPath()));
