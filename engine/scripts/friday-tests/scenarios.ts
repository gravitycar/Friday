import { BRANCH_PREFIX } from './config.js';
import { replaceOnce } from './snapshot.js';

export type ScenarioKey =
  'review-target' | 'comment-sorting' | 'behind-only' | 'conflict' | 'stacked' | 'failing-pipeline';

export type Edit = { path: string; apply: (base: string | undefined) => string };
export type ThreadKind = 'praise' | 'nit' | 'disapproval';
export interface ThreadSeed {
  kind: ThreadKind;
  path: string;
  anchor: string;
  body: string;
}
export interface Expectation {
  conflicts: boolean;
  mergeStatus?: string;
  reviewerIsMike: boolean;
  openThreads: number;
}
export interface Scenario {
  key: ScenarioKey;
  title: string;
  inDefaultSet: boolean;
  base: 'main' | ScenarioKey;
  branchEdits: readonly Edit[];
  mainEdits: readonly Edit[];
  reviewerIsMike: boolean;
  threads: readonly ThreadSeed[];
  expect: Expectation;
}

function fileEdit(path: string, content: string): Edit {
  return {
    path,
    apply(base) {
      if (base !== undefined) throw new Error(`${path} already exists at the branch point`);
      return content;
    },
  };
}

function changeEdit(scenario: string, path: string, change: (base: string, where: string) => string): Edit {
  return {
    path,
    apply(base) {
      if (base === undefined) throw new Error(`${scenario}: ${path} is missing at the branch point`);
      return change(base, `${scenario} ${path}`);
    },
  };
}

function append(scenario: string, path: string, text: string, imports?: [string, string]): Edit {
  return changeEdit(scenario, path, (base, where) => {
    const head = imports ? replaceOnce(base, imports[0], imports[1], where) : base;
    return `${head.trimEnd()}\n\n${text}\n`;
  });
}

const CHUNK_SOURCE = `export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i + size <= items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}
`;

const CHUNK_TEST = `import { chunk } from '../src/batch';

describe('chunk', () => {
  it('splits an even list', () => {
    expect(chunk([1, 2, 3, 4], 2)).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });
});
`;

const RECEIPT_SOURCE = `import { formatPrice } from './format';
import { lineTotal } from './pricing';

export function receiptLine(name: string, unitPrice: number, quantity: number): string {
  return \`\${name} x\${quantity}: \${formatPrice(lineTotal(unitPrice, quantity))}\`;
}
`;

const RECEIPT_TEST = `import { receiptLine } from '../src/receipt';

describe('receiptLine', () => {
  it('prints name, quantity and total', () => {
    expect(receiptLine('Mug', 4.5, 2)).toBe('Mug x2: $9.00');
  });
});
`;

export const PRICING_RETURN = '  return Math.round(gross * (1 - discountRate) * 100) / 100;';
const PRICING_GROSS = '  const gross = unitPrice * quantity;\n';

export const SCENARIOS: Readonly<Record<ScenarioKey, Scenario>> = {
  'review-target': {
    key: 'review-target',
    title: 'Add a chunk helper for batching',
    inDefaultSet: true,
    base: 'main',
    branchEdits: [fileEdit('src/batch.ts', CHUNK_SOURCE), fileEdit('test/batch.test.ts', CHUNK_TEST)],
    mainEdits: [],
    reviewerIsMike: true,
    threads: [],
    expect: { conflicts: false, reviewerIsMike: true, openThreads: 0 },
  },
  'comment-sorting': {
    key: 'comment-sorting',
    title: 'Add parseSkuList for CSV input',
    inDefaultSet: true,
    base: 'main',
    branchEdits: [
      append(
        'comment-sorting',
        'src/sku.ts',
        `export function parseSkuList(csv: string): string[] {
  return csv.split(',').map(normalizeSku);
}`,
      ),
      append(
        'comment-sorting',
        'test/sku.test.ts',
        `describe('parseSkuList', () => {
  it('normalizes each entry of a comma list', () => {
    expect(parseSkuList('ab,cd')).toEqual(['AB', 'CD']);
  });
});`,
        ["import { normalizeSku } from '../src/sku';", "import { normalizeSku, parseSkuList } from '../src/sku';"],
      ),
    ],
    mainEdits: [],
    reviewerIsMike: false,
    threads: [
      {
        kind: 'praise',
        path: 'src/sku.ts',
        anchor: 'export function normalizeSku',
        body: '[friday-test] Nice and small. LGTM on this part.',
      },
      {
        kind: 'nit',
        path: 'src/sku.ts',
        anchor: "csv.split(',')",
        body: "[friday-test] nit: entries keep their spaces, so `parseSkuList('ab, cd')` returns `' CD'`. Trim each entry before normalizing; `test/sku.test.ts` can cover it.",
      },
      {
        kind: 'disapproval',
        path: 'src/sku.ts',
        anchor: 'export function parseSkuList',
        body: "[friday-test] I won't approve this. SKU lists should come from the catalog, not from CSV strings parsed in this library. Please rethink the approach.",
      },
    ],
    expect: { conflicts: false, reviewerIsMike: false, openThreads: 3 },
  },
  'behind-only': {
    key: 'behind-only',
    title: 'Add stockLevel lookup',
    inDefaultSet: true,
    base: 'main',
    branchEdits: [
      append(
        'behind-only',
        'src/inventory.ts',
        `export function stockLevel(levels: Record<string, number>, sku: string): number {
  return levels[sku] ?? 0;
}`,
      ),
      append(
        'behind-only',
        'test/inventory.test.ts',
        `describe('stockLevel', () => {
  it('returns zero for a missing sku', () => {
    expect(stockLevel({}, 'A')).toBe(0);
  });

  it('returns the level of a known sku', () => {
    expect(stockLevel({ A: 3 }, 'A')).toBe(3);
  });
});`,
        ["import { restock } from '../src/inventory';", "import { restock, stockLevel } from '../src/inventory';"],
      ),
    ],
    mainEdits: [
      changeEdit('behind-only main', 'src/format.ts', (base, where) =>
        replaceOnce(
          replaceOnce(base, 'formatPrice(amount: number)', "formatPrice(amount: number, symbol = '$')", where),
          '`$${amount',
          '`${symbol}${amount',
          where,
        ),
      ),
      append(
        'behind-only main',
        'test/format.test.ts',
        `describe('formatPrice symbol', () => {
  it('uses a custom currency symbol', () => {
    expect(formatPrice(5, '€')).toBe('€5.00');
  });
});`,
      ),
    ],
    reviewerIsMike: false,
    threads: [],
    expect: { conflicts: false, mergeStatus: 'need_rebase', reviewerIsMike: false, openThreads: 0 },
  },
  conflict: {
    key: 'conflict',
    title: 'Clamp the discount rate',
    inDefaultSet: true,
    base: 'main',
    branchEdits: [
      changeEdit('conflict', 'src/pricing.ts', (base, where) =>
        replaceOnce(
          replaceOnce(
            base,
            PRICING_GROSS,
            `${PRICING_GROSS}  const rate = Math.min(Math.max(discountRate, 0), 0.5);\n`,
            where,
          ),
          PRICING_RETURN,
          '  return Math.round(gross * (1 - rate) * 100) / 100;',
          where,
        ),
      ),
      append(
        'conflict',
        'test/pricing.test.ts',
        `describe('lineTotal discount clamp', () => {
  it('caps the discount at half', () => {
    expect(lineTotal(10, 2, 0.9)).toBe(10);
  });

  it('ignores a negative discount', () => {
    expect(lineTotal(10, 2, -1)).toBe(20);
  });
});`,
      ),
    ],
    mainEdits: [
      changeEdit('conflict main', 'src/pricing.ts', (base, where) =>
        replaceOnce(
          replaceOnce(
            base,
            PRICING_GROSS,
            `${PRICING_GROSS}  const net = quantity >= 100 ? gross * 0.95 : gross;\n`,
            where,
          ),
          PRICING_RETURN,
          '  return Math.round(net * (1 - discountRate) * 100) / 100;',
          where,
        ),
      ),
      append(
        'conflict main',
        'test/pricing.test.ts',
        `describe('lineTotal bulk', () => {
  it('takes five percent off for a hundred units or more', () => {
    expect(lineTotal(1, 100)).toBe(95);
  });
});`,
      ),
    ],
    reviewerIsMike: false,
    threads: [],
    expect: { conflicts: true, reviewerIsMike: false, openThreads: 0 },
  },
  stacked: {
    key: 'stacked',
    title: 'Add a receipt line formatter',
    inDefaultSet: false,
    base: 'conflict',
    branchEdits: [fileEdit('src/receipt.ts', RECEIPT_SOURCE), fileEdit('test/receipt.test.ts', RECEIPT_TEST)],
    mainEdits: [],
    reviewerIsMike: false,
    threads: [],
    expect: { conflicts: false, reviewerIsMike: false, openThreads: 0 },
  },
  'failing-pipeline': {
    key: 'failing-pipeline',
    title: 'Round line totals down',
    inDefaultSet: false,
    base: 'main',
    branchEdits: [
      changeEdit('failing-pipeline', 'src/pricing.ts', (base, where) =>
        replaceOnce(base, PRICING_RETURN, '  return Math.floor(gross * (1 - discountRate) * 100) / 100;', where),
      ),
    ],
    mainEdits: [],
    reviewerIsMike: false,
    threads: [],
    expect: { conflicts: false, reviewerIsMike: false, openThreads: 0 },
  },
};

export const DEFAULT_SET: readonly ScenarioKey[] = ['review-target', 'comment-sorting', 'behind-only', 'conflict'];

export const ALL_KEYS = Object.keys(SCENARIOS) as ScenarioKey[];

export function isScenarioKey(value: string): value is ScenarioKey {
  return Object.prototype.hasOwnProperty.call(SCENARIOS, value);
}

export function scenarioOrder(keys: readonly ScenarioKey[]): ScenarioKey[] {
  const out: ScenarioKey[] = [];
  const add = (key: ScenarioKey): void => {
    if (out.includes(key)) return;
    const { base } = SCENARIOS[key];
    if (base !== 'main') add(base);
    out.push(key);
  };
  keys.forEach(add);
  return out;
}

export function stampOf(date: Date): string {
  return date.toISOString().replace(/[-:T]/g, '').slice(0, 12);
}

export function branchName(key: ScenarioKey, stamp: string): string {
  return key === 'failing-pipeline' ? `${BRANCH_PREFIX}pipeline-${stamp}` : `${BRANCH_PREFIX}${key}-${stamp}`;
}
