import fs from 'node:fs/promises';
import { compile, type JSONSchema } from 'json-schema-to-typescript';

interface ContractSchema {
  title?: string;
  oneOf?: unknown;
  definitions: Record<string, unknown>;
  [key: string]: unknown;
}

export async function renderContractTypes(schemaFile: string): Promise<string> {
  const schema = JSON.parse(await fs.readFile(schemaFile, 'utf8')) as ContractSchema;
  const { oneOf, ...rest } = schema;
  const derived = {
    ...rest,
    title: 'ApiContract',
    type: 'object',
    definitions: { ...schema.definitions, ApiMessage: { title: 'ApiMessage', oneOf } },
  };
  return compile(derived as JSONSchema, 'ApiContract', {
    bannerComment: '/* Generated from contract/friday-api.schema.json by npm run gen:api. Do not edit. */',
    unreachableDefinitions: true,
    additionalProperties: false,
    format: false,
    strictIndexSignatures: true,
  });
}
