export interface MrRef {
  project: string;
  iid: number;
}

export const MR_REF_RE = /^([\w.-]+(?:\/[\w.-]+)+)!([1-9]\d{0,9})$/;

const MAX_TARGET = 300;

export function parseMrRef(ref: string): MrRef | null {
  const m = MR_REF_RE.exec(ref);
  if (!m) return null;
  return { project: m[1] as string, iid: Number(m[2]) };
}

export function sameMrRef(a: string, b: string): boolean {
  const x = parseMrRef(a);
  const y = parseMrRef(b);
  if (!x || !y) return false;
  return x.project.toLowerCase() === y.project.toLowerCase() && x.iid === y.iid;
}

export function formatMrRef(r: MrRef): string {
  return `${r.project}!${r.iid}`;
}

function fit(prefix: string, variable: string, suffix: string): string {
  const room = MAX_TARGET - prefix.length - suffix.length;
  const middle = variable.length <= room ? variable : `${variable.slice(0, Math.max(0, room - 1))}…`;
  return `${prefix}${middle}${suffix}`;
}

export const targets = {
  thread: (ref: MrRef, thread: string): string => `${formatMrRef(ref)} thread ${thread}`,
  note: (ref: MrRef, note: number): string => `${formatMrRef(ref)} note ${note}`,
  line: (ref: MrRef, file: string, side: 'new' | 'old', line: number): string =>
    fit(`${formatMrRef(ref)} `, file, `:${line} (${side})`),
  mr: (ref: MrRef): string => formatMrRef(ref),
  ciJob: (ref: MrRef, name: string, id: number): string => fit(`${formatMrRef(ref)} job `, name, ` (${id})`),
};

export function cutTarget(text: string): string {
  return text.length <= MAX_TARGET ? text : `${text.slice(0, MAX_TARGET - 1)}…`;
}
