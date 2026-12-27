// Keeps the tutorials in docs/ true: their code is their programs', every output they show is what the programs print,
// their links to files lead somewhere, and the programs compile without errors.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as checkAndSimulate from "../examples/check-and-simulate.js";
import * as gettingStarted from "../examples/getting-started.js";
import * as workingTogether from "../examples/working-together.js";

const ROOT = resolve(import.meta.dirname, "..");
const DOCS = join(ROOT, "docs");
const EXAMPLES = join(ROOT, "examples");

const read = (file: string) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const folders: string[] = [];
const tempFolder = () => {
  const folder = mkdtempSync(join(tmpdir(), "alps-tutorials-"));
  folders.push(folder);
  return folder;
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** The snippets are the program's `// [name]` parts, all of them, in the same order. */
function showsTheProgramsCode(page: string, program: string): void {
  const parts = new Map<string, string>();
  for (const p of read(join(EXAMPLES, program)).matchAll(/^( *)\/\/ \[(\w+)\]\n(.*?)\n *\/\/ \[\/\2\]/gms)) {
    const indent = p[1].length;
    parts.set(p[2], p[3].split("\n").map((l) => (l.length >= indent ? l.slice(indent) : l.trim())).join("\n"));
  }
  const snippets = new Map<string, string>();
  for (const s of read(join(DOCS, page)).matchAll(/<!-- snippet: (\w+) -->\n```\w+\n(.*?)\n```/gs)) snippets.set(s[1], s[2]);
  expect(parts.size).toBeGreaterThan(0);
  expect([...snippets.keys()], "the tutorial shows every part of the program, in order").toEqual([...parts.keys()]);
  for (const [name, code] of parts) expect(snippets.get(name), `snippet ${name}`).toBe(code);
}

/** The complete output, and the piece shown after a snippet ("..." stands for left out lines at its end). */
async function showsTheProgramsOutput(page: string, main: () => Promise<void>): Promise<void> {
  const text = read(join(DOCS, page));
  const all = /<!-- output -->\n```text\n(.*?)\n```/s.exec(text);
  expect(all).not.toBeNull();
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);   // the library's warning about load issues
  await main();
  vi.restoreAllMocks();
  const output = lines.join("\n").trim();
  expect(output).toBe(all![1]);
  const pieces = [...text.matchAll(/```ts\n[^\n]*(?:\n(?!```)[^\n]*)*\n```\n\n```text\n(.*?)\n```/gs)];
  expect(pieces.length).toBeGreaterThan(0);
  for (const piece of pieces) {
    const shown = piece[1].replace(/\n *\.\.\.$/, "");
    expect(`\n${output}\n`.includes(`\n${shown}\n`), shown).toBe(true);
  }
}

/** Links to files of the repository lead somewhere, and those to a heading find it. */
function hasWorkingLinks(page: string): void {
  for (const link of read(join(DOCS, page)).matchAll(/\]\((?!https?:)([^)#]*)(?:#([^)]+))?\)/g)) {
    const file = link[1] ? resolve(DOCS, link[1]) : join(DOCS, page);
    expect(existsSync(file), `${page}: ${link[1]}`).toBe(true);
    if (!link[2]) continue;
    const anchors = [...read(file).matchAll(/^#+ (.*)$/gm)]
      .map((h) => h[1].toLowerCase().replace(/[^\w\- ]/g, "").replaceAll(" ", "-"));
    expect(anchors, `${page}: ${link[0]}`).toContain(link[2]);
  }
}

describe("the tutorials", () => {
  it("GETTING_STARTED.md", async () => {
    const folder = tempFolder();
    showsTheProgramsCode("GETTING_STARTED.md", "getting-started.ts");
    await showsTheProgramsOutput("GETTING_STARTED.md", () => gettingStarted.main(folder));
    hasWorkingLinks("GETTING_STARTED.md");
    expect(existsSync(join(folder, "order-process.owl"))).toBe(true);
    expect(existsSync(join(folder, "order-process.ttl"))).toBe(true);
  });

  it("WORKING_TOGETHER.md", async () => {
    const folder = tempFolder();
    showsTheProgramsCode("WORKING_TOGETHER.md", "working-together.ts");
    await showsTheProgramsOutput("WORKING_TOGETHER.md", () => workingTogether.main(folder));
    hasWorkingLinks("WORKING_TOGETHER.md");
  });

  it("CHECK_AND_SIMULATE.md", async () => {
    showsTheProgramsCode("CHECK_AND_SIMULATE.md", "check-and-simulate.ts");
    await showsTheProgramsOutput("CHECK_AND_SIMULATE.md", () => checkAndSimulate.main(join(DOCS, "holiday-request.owl")));
    hasWorkingLinks("CHECK_AND_SIMULATE.md");
  });

  it("have programs that compile without errors", () => {
    // tsconfig.json covers src/ only; this checks the examples as strictly, against the sources
    const folder = tempFolder();
    const config = join(folder, "tsconfig.json");
    writeFileSync(config, JSON.stringify({
      compilerOptions: {
        target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", lib: ["ES2023", "DOM"], strict: true,
        noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true,
        types: ["node"], typeRoots: [join(ROOT, "node_modules", "@types")],
        paths: { "alps-typescript-api/node": [join(ROOT, "src", "node.ts")] },
      },
      files: ["getting-started.ts", "working-together.ts", "check-and-simulate.ts"].map((f) => join(EXAMPLES, f)),
    }));
    const tsc = spawnSync(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", config],
      { cwd: ROOT, encoding: "utf8" });
    expect(tsc.stdout + tsc.stderr).toBe("");
    expect(tsc.status).toBe(0);
  }, 120_000);
});
