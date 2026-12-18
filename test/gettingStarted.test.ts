// Keeps docs/GETTING_STARTED.md true: its code is the program's, its output is what the program prints, and the
// program compiles without errors.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const PROGRAM = join(ROOT, "examples", "getting-started.ts");
const TUTORIAL = join(ROOT, "docs", "GETTING_STARTED.md");

const read = (file: string) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const folders: string[] = [];
const tempFolder = () => {
  const folder = mkdtempSync(join(tmpdir(), "alps-getting-started-"));
  folders.push(folder);
  return folder;
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("docs/GETTING_STARTED.md", () => {
  it("shows the program's code", () => {
    const regions = new Map<string, string>();
    for (const r of read(PROGRAM).matchAll(/^( *)\/\/ \[(\w+)\]\n(.*?)\n *\/\/ \[\/\2\]/gms)) {
      const indent = r[1].length;
      regions.set(r[2], r[3].split("\n").map((l) => (l.length >= indent ? l.slice(indent) : l.trim())).join("\n"));
    }
    const snippets = new Map<string, string>();
    for (const s of read(TUTORIAL).matchAll(/<!-- snippet: (\w+) -->\n```\w+\n(.*?)\n```/gs)) snippets.set(s[1], s[2]);
    expect(regions.size).toBeGreaterThan(0);
    expect([...snippets.keys()], "the tutorial shows every part of the program, in order").toEqual([...regions.keys()]);
    for (const [name, code] of regions) expect(snippets.get(name), `snippet ${name}`).toBe(code);
  });

  it("shows the program's output", async () => {
    const expected = /<!-- output -->\n```text\n(.*?)\n```/s.exec(read(TUTORIAL));
    expect(expected).not.toBeNull();
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    const folder = tempFolder();
    const { main } = await import("../examples/getting-started.js");
    await main(folder);
    vi.restoreAllMocks();
    expect(lines.join("\n").trim()).toBe(expected![1]);
    expect(existsSync(join(folder, "order-process.owl"))).toBe(true);
    expect(existsSync(join(folder, "order-process.ttl"))).toBe(true);
  });

  it("compiles the program without errors", () => {
    // tsconfig.json covers src/ only; this checks the example as strictly, against the sources
    const folder = tempFolder();
    const config = join(folder, "tsconfig.json");
    writeFileSync(config, JSON.stringify({
      compilerOptions: {
        target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", lib: ["ES2023", "DOM"], strict: true,
        noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true,
        types: ["node"], typeRoots: [join(ROOT, "node_modules", "@types")],
        paths: { "alps-typescript-api/node": [join(ROOT, "src", "node.ts")] },
      },
      files: [PROGRAM],
    }));
    const tsc = spawnSync(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", config],
      { cwd: ROOT, encoding: "utf8" });
    expect(tsc.stdout + tsc.stderr).toBe("");
    expect(tsc.status).toBe(0);
  }, 120_000);
});
