import { copyFile, mkdir, readdir } from "node:fs/promises";

const bridge = new URL("../../../integrations/dsp7-bridge/", import.meta.url);
const target = new URL("../dist/seat/", import.meta.url);
await mkdir(target, { recursive: true });
for (const name of await readdir(bridge)) {
  if (name.endsWith(".py")) await copyFile(new URL(name, bridge), new URL(name, target));
}
await copyFile(new URL("worker.py", import.meta.url), new URL("worker.py", target));
