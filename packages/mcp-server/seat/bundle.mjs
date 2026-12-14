// The portable entry runs beside dist/seat/ on a computer without node_modules.
import { build } from "esbuild";
await build({
  entryPoints: ["dist/seat-stdio.js"],
  outfile: "dist/paperclip-seat.mjs",
  platform: "node",
  target: "node24",
  format: "esm",
  bundle: true,
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});

import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
const files = readdirSync("dist/seat").filter(name => name.endsWith(".py")).sort();
execFileSync(process.platform === "win32" ? "python" : "python3", ["-c", [
  "import sys, zipfile",
  "with zipfile.ZipFile('paperclip-seat-mcp.zip', 'w', zipfile.ZIP_DEFLATED) as archive:",
  "    for name in sys.argv[1:]: archive.write(name)",
].join("\n"), "paperclip-seat.mjs", ...files.map(name => "seat/" + name)], { cwd:"dist" });
