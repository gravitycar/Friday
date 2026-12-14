import type { CommandLineTemplate } from '../jobs/registry.js';
import { PLACEHOLDER_RE } from '../jobs/template.js';
import { CommandLineError } from './errors.js';

export const SAFE_TOKEN = /^[A-Za-z0-9_./:=@+,-]+$/;

export function expandCommandLines(
  templates: readonly CommandLineTemplate[],
  values: Readonly<Record<string, string>>,
): string[] {
  return templates.map((template, index) => {
    if (template.length === 0) throw new CommandLineError(`command line ${index} has no tokens`);
    const tokens = template.map((token) => {
      const filled = token.replace(PLACEHOLDER_RE, (_m, name: string) => {
        const value = Object.hasOwn(values, name) ? values[name] : undefined;
        if (value === undefined || value === '')
          throw new CommandLineError(`command line ${index} needs a value for ${name}`);
        return value;
      });
      const bad = /[^A-Za-z0-9_./:=@+,-]/.exec(filled);
      if (!SAFE_TOKEN.test(filled))
        throw new CommandLineError(
          `command line ${index} token ${JSON.stringify(filled)} has a character that is not allowed: ${JSON.stringify(bad?.[0] ?? '')}`,
        );
      return filled;
    });
    if (tokens[0] === 'git') throw new CommandLineError(`command line ${index} may not start with git`);
    return tokens.join(' ');
  });
}
