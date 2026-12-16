const DEBUG = false;

export function debug(...args: unknown[]): void {
  if (DEBUG) console.debug("[plaud-meetings]", ...args);
}

export function error(...args: unknown[]): void {
  console.error("[plaud-meetings]", ...args);
}
