/**
 * The library's log, like the SLF4J logging of alps.java.api: SiSi writes a summary of every run at info level, details
 * (subjects, findings, iterations, validation reuse) at debug level; problems on loading are warnings.
 *
 * By default debug and info messages are dropped and warnings go to `console.warn`. To see everything:
 *
 * ```ts
 * import { setLogger } from "alps-typescript-api";
 * setLogger({ debug: console.debug, info: console.info, warn: console.warn });
 * ```
 */

/** Receives the library's log messages. */
export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
}

const DEFAULT_LOGGER: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: (message) => console.warn(message),
};

let current: Logger = DEFAULT_LOGGER;

/** Sends the library's log messages to a logger; `undefined` restores the default (warnings to console.warn). */
export function setLogger(logger: Logger | undefined): void {
  current = logger ?? DEFAULT_LOGGER;
}

/** @internal The library's log: the logger set with setLogger, looked up at every call. */
export const log: Logger = {
  debug: (message) => current.debug(message),
  info: (message) => current.info(message),
  warn: (message) => current.warn(message),
};

/** @internal Whether debug messages are wanted (false for the default logger), to skip building them. */
export function debugEnabled(): boolean {
  return current !== DEFAULT_LOGGER;
}
