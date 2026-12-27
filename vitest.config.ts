// The programs in examples/ import the package as a user would ("alps-typescript-api/node"); the tests run them
// against the sources, so that they need no build of dist/.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "alps-typescript-api/node": fileURLToPath(new URL("./src/node.ts", import.meta.url)) },
  },
});
