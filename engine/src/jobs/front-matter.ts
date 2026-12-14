import {
  type Document,
  type Node,
  type Pair,
  LineCounter,
  Scalar,
  isAlias,
  isMap,
  isScalar,
  parseDocument,
  visit,
} from 'yaml';
import { FrontMatterError, JobFileFormatError } from './errors.js';

export interface FrontMatter {
  text: string;
  yamlStart: number;
  yamlText: string;
  bodyStart: number;
  body: string;
  doc: Document.Parsed;
  lines: LineCounter;
}

export interface Located {
  message: string;
  line: number | null;
  field: string | null;
}

const OPENING_RE = /^---\r?\n/;
const PLAIN_STRING_RE = /^[A-Za-z][A-Za-z0-9_./+-]*$/;
const RESERVED_PLAIN = new Set(['true', 'false', 'null', '~', 'yes', 'no', 'on', 'off', 'y', 'n']);

export function lineOfOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

export function fileLine(fm: FrontMatter, yamlOffset: number): number {
  return lineOfOffset(fm.text, fm.yamlStart + yamlOffset);
}

function fail(message: string, line: number | null, field: string | null = null): never {
  throw new FrontMatterError([{ message, line, field }]);
}

export function splitFrontMatter(text: string): FrontMatter {
  const open = OPENING_RE.exec(text);
  if (!open) fail('job.md must start with a --- front matter block', 1);
  const yamlStart = open[0].length;
  let closeAt = -1;
  let bodyStart = text.length;
  let pos = yamlStart;
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos);
    const end = nl === -1 ? text.length : nl;
    const line = text.slice(pos, end).replace(/\r$/, '');
    if (line === '---') {
      closeAt = pos;
      bodyStart = nl === -1 ? text.length : nl + 1;
      break;
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  if (closeAt === -1) fail('the front matter block is not closed; add a --- line after it', 1);

  const yamlText = text.slice(yamlStart, closeAt);
  const lines = new LineCounter();
  const doc = parseDocument(yamlText, { lineCounter: lines, uniqueKeys: true, schema: 'core', prettyErrors: false });
  const fm: FrontMatter = { text, yamlStart, yamlText, bodyStart, body: text.slice(bodyStart), doc, lines };

  if (doc.errors.length > 0) {
    throw new FrontMatterError(
      doc.errors.map((e) => ({
        message: e.message.split('\n')[0] ?? e.message,
        line: fileLine(fm, e.pos[0]),
        field: null,
      })),
    );
  }
  if (!isMap(doc.contents)) {
    fail('the front matter must be a list of "field: value" lines', 2);
  }

  const refused: Located[] = [];
  visit(doc, (_key, node) => {
    const n = node as Node;
    const offset = n.range?.[0] ?? 0;
    if (isAlias(n) || (n as { anchor?: string }).anchor || (n as { tag?: string }).tag) {
      refused.push({ message: 'anchors, aliases and tags are not supported', line: fileLine(fm, offset), field: null });
    }
  });
  for (const item of doc.contents.items) {
    const key = item.key;
    if (!isScalar(key) || key.type !== 'PLAIN' || typeof key.value !== 'string') {
      const offset = (key as Node | null)?.range?.[0] ?? 0;
      refused.push({ message: 'front matter field names must be plain text', line: fileLine(fm, offset), field: null });
    }
  }
  if (refused.length > 0) throw new FrontMatterError(refused);
  return fm;
}

export function topLevelPairs(fm: FrontMatter): Map<string, Pair<Scalar, Node>> {
  const out = new Map<string, Pair<Scalar, Node>>();
  if (!isMap(fm.doc.contents)) return out;
  for (const item of fm.doc.contents.items) {
    const key = item.key as unknown as Scalar;
    out.set(String(key.value), item as unknown as Pair<Scalar, Node>);
  }
  return out;
}

function formatValue(old: Scalar, value: string | number | boolean): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new JobFileFormatError('', 'a number must be finite');
    return String(value);
  }
  const needsDouble = [...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
  if (old.type === 'QUOTE_SINGLE' && !needsDouble) return `'${value.replaceAll("'", "''")}'`;
  if (old.type === 'QUOTE_DOUBLE' || needsDouble) return JSON.stringify(value);
  if (PLAIN_STRING_RE.test(value) && !RESERVED_PLAIN.has(value.toLowerCase())) return value;
  return JSON.stringify(value);
}

export function spliceScalar(fm: FrontMatter, field: string, value: string | number | boolean): string {
  const pair = topLevelPairs(fm).get(field);
  if (!pair) throw new JobFileFormatError(field, `${field} is not in job.md; add it by hand`);
  const node = pair.value;
  const simple =
    isScalar(node) && (node.type === 'PLAIN' || node.type === 'QUOTE_DOUBLE' || node.type === 'QUOTE_SINGLE');
  if (!simple || !node.range) {
    throw new JobFileFormatError(
      field,
      `${field} is not written as a single-line value, so Friday cannot edit it; edit job.md by hand`,
    );
  }
  const start = fm.yamlStart + node.range[0];
  const end = fm.yamlStart + node.range[1];
  const source = fm.text.slice(start, end);
  if (source === '' || source.includes('\n')) {
    throw new JobFileFormatError(
      field,
      `${field} is not written as a single-line value, so Friday cannot edit it; edit job.md by hand`,
    );
  }
  try {
    return fm.text.slice(0, start) + formatValue(node, value) + fm.text.slice(end);
  } catch (err) {
    if (err instanceof JobFileFormatError) throw new JobFileFormatError(field, `${field}: ${err.message}`);
    throw err;
  }
}
