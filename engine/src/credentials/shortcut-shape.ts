export const SHORTCUT_PREFIXED_BODY = '[a-z]{3}_[a-z]{2}_[A-Za-z0-9_-]';
export const SHORTCUT_PREFIXED_FORMAT = new RegExp(`^${SHORTCUT_PREFIXED_BODY}{100,300}$`);
export const SHORTCUT_PREFIXED_ANYWHERE_SOURCE = `(?<![A-Za-z0-9_-])${SHORTCUT_PREFIXED_BODY}{100,}`;
