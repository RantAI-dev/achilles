// Reads the descriptions of the copies in vendor/ (vendor/sources/<copy>.toml, fields in
// vendor/README.md) for scripts/vendor-copy.sh and scripts/vendor-test.sh, which are shell and
// cannot read TOML. Prints one record per line, <copy> TAB <field> TAB <value>, a list as one record
// per entry. A description that is not valid prints one line for each fault and exits 1.
//
//   bun scripts/lib/vendor-sources.mjs <folder of the descriptions>
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const text = (v) => typeof v === "string" && v.trim() !== "" && !/[\t\n]/.test(v);
const list = (v) => Array.isArray(v) && v.every(text);
// A path inside the copy, written the way the hash list writes it.
const paths = (v) => list(v) && v.every((p) => !/^\/|\/$|(^|\/)\.{1,2}(\/|$)/.test(p));

const required = {
  upstream: [text, "the address of the upstream repository"],
  commit: [(v) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v), "the full 40 character commit"],
  version: [text, "the upstream version"],
  licence: [text, "the licence of the copied files"],
  left_out: [paths, "a list of paths, [] when nothing is left out"],
  added: [paths, "a list of paths, [] when we added nothing"],
  tests: [(v) => typeof v === "boolean", "true or false"],
  security: [text, "the address where upstream publishes security news"],
};
const optional = {
  features: [list, "a list of Cargo features"],
  optimise: [(v) => typeof v === "boolean", "true or false"],
  reason: [text, "one line of text"],
};

const dir = process.argv[2];
const names = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".toml")).sort() : [];
const records = [];
const faults = [];
for (const name of names) {
  const file = join(dir, name);
  const copy = name.slice(0, -".toml".length);
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(copy) || copy === "sources" || copy === "patches") {
    faults.push(`${file}: '${copy}' cannot be the name of a copy`);
    continue;
  }
  let toml;
  try {
    toml = Bun.TOML.parse(readFileSync(file, "utf8"));
  } catch (e) {
    faults.push(`${file} is not valid TOML: ${String(e.message).split("\n")[0]}`);
    continue;
  }
  const known = { ...required, ...optional };
  for (const field of Object.keys(toml)) {
    if (!Object.hasOwn(known, field)) faults.push(`${file}: unknown field '${field}'`);
  }
  for (const [field, [valid, what]] of Object.entries(known)) {
    if (!(field in toml) && field in optional) continue;
    if (!valid(toml[field])) faults.push(`${file}: ${field} must be ${what}`);
  }
  if (toml.tests === false && !("reason" in toml)) {
    faults.push(`${file}: tests are off without a reason`);
  }
  for (const field of ["tests", "optimise", "reason", "features", "left_out", "added"]) {
    for (const value of [toml[field] ?? []].flat()) records.push(`${copy}\t${field}\t${value}`);
  }
}
for (const line of faults.length > 0 ? faults.map((f) => `vendor: ${f}`) : records) console.log(line);
process.exit(faults.length > 0 ? 1 : 0);
