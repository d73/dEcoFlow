import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const root = new URL("../dist/", import.meta.url);
const top = (await readdir(root)).sort();
assert.deepEqual(top, ["assets", "index.html"]);
const assets = await readdir(new URL("assets/", root));
assert(assets.some(name => name.endsWith(".js")), "Missing bundled JavaScript");
for (const name of assets) {
  assert(/^[\w.-]+\.(?:css|js|png|svg|woff2)$/.test(name), "Unexpected asset name or file type");
}
const forbidden = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /(?:ECOFLOW_(?:EMAIL|PASSWORD|TOKEN|SERIAL)|DEVICE_SN)\s*=/i,
  /config[/\\]secrets|ecoflow\.txt/i,
  /mock-login-token|mock-broker-password|TEST0001|TESTDEV4821|browser-fixture-only|browser-test-token|browser-test-broker/,
];
for (const path of ["index.html", ...assets.map(name => join("assets", name))]) {
  if (!/\.(?:html|css|js|svg)$/.test(path)) continue;
  const contents = await readFile(new URL(path.replaceAll("\\", "/"), root), "utf8");
  for (const pattern of forbidden) {
    assert(!pattern.test(contents), "Unexpected credential or simulator marker in " + path);
  }
}
console.log("Pages artifact contains only the expected frontend files and no credential or simulator markers.");
