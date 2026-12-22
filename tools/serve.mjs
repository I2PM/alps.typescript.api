// A tiny static server for the browser test: browser-test/ at /, the conformance suite at /suite/, and the list of
// its models at /suite-index.json (with the base IRIs Node's loadDocument would use, so results are comparable), and
// its merge cases at /suite-merges.json.
// Usage: node tools/serve.mjs [port]   (the suite is found next to this project or through ALPS_CONFORMANCE)

import { createServer } from "node:http";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const site = join(root, "browser-test");
const suite = resolve(process.env.ALPS_CONFORMANCE ?? join(root, "..", "alps.conformance"));
const port = Number(process.argv[2] ?? 8123);
const types = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".map": "application/json" };

function models(dir) {
  return readdirSync(dir).flatMap((n) => {
    const path = join(dir, n);
    return statSync(path).isDirectory() ? models(path) : [path];
  });
}

function inside(base, path) {
  const full = normalize(join(base, path));
  return full === base || full.startsWith(base + sep) ? full : undefined;
}

createServer((req, res) => {
  const url = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  if (url === "/suite-index.json") {
    const list = models(join(suite, "models")).sort().map((p) => ({
      path: relative(join(suite, "models"), p).replaceAll("\\", "/"),
      baseIri: pathToFileURL(p).href,
    }));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(list));
    return;
  }
  if (url === "/suite-merges.json") {
    // the merge cases: each with the files of base, ours and theirs and the base IRIs loadDocument would use
    const dir = join(suite, "merges");
    const list = existsSync(dir) ? readdirSync(dir).sort().map((name) => ({
      name,
      files: Object.fromEntries(["base", "ours", "theirs"].map((side) => {
        const file = readdirSync(join(dir, name)).find((f) => f.startsWith(side + "."));
        return [side, { path: `merges/${name}/${file}`, baseIri: pathToFileURL(join(dir, name, file)).href }];
      })),
    })) : [];
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(list));
    return;
  }
  const file = url.startsWith("/suite/") ? inside(suite, url.slice(7)) : inside(site, url === "/" ? "index.html" : url.slice(1));
  if (!file || !existsSync(file) || statSync(file).isDirectory()) {
    res.writeHead(404).end("not found");
    return;
  }
  res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" })
    .end(readFileSync(file));
}).listen(port, () => console.log(`browser test on http://localhost:${port}/ (suite: ${suite})`));
