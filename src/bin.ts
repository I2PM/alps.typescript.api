#!/usr/bin/env node
// The `alps` command (package.json "bin"); see cli.ts.

import { run } from "./cli.js";
import { setLogger } from "./logging.js";

// As alps.java.api's command line: the problems that matter are reported by the command itself, not the log.
setLogger({ debug: () => undefined, info: () => undefined, warn: () => undefined });
process.exitCode = await run(process.argv.slice(2), process.stdout, process.stderr);
