import type { TokenStore } from './tokens.js';

export async function gitHttpAuthEnv(
  store: TokenStore,
  baseUrl = 'https://gitlab.com/',
): Promise<Record<string, string>> {
  const token = await store.read('gitlab');
  const basic = Buffer.from(`oauth2:${token}`, 'utf8').toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${baseUrl}.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    GIT_TERMINAL_PROMPT: '0',
  };
}
