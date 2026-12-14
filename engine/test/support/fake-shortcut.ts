import type { ShortcutTransport } from '../../src/shortcut/client.js';

export type ShortcutHandler = (apiPath: string, query?: Record<string, string>) => unknown;

export class FakeShortcut implements ShortcutTransport {
  readonly calls: { apiPath: string; query?: Record<string, string> }[] = [];

  constructor(private readonly routes: [string, ShortcutHandler][]) {}

  get(apiPath: string, query?: Record<string, string>): Promise<unknown> {
    this.calls.push({ apiPath, query });
    const route = this.routes.find(([re]) => new RegExp(re).test(apiPath));
    if (!route) return Promise.reject(new Error(`No fake route for GET ${apiPath}`));
    return Promise.resolve(route[1](apiPath, query));
  }
}
