// Fails when a production dependency's licence is not one the project accepts (SEC-048).
// Reads `pnpm licenses list --prod --json -r` on stdin.
import { readFileSync } from "node:fs";

const ALLOWED = new Set([
  "0BSD",
  "Apache-2.0",
  "Apache-2.0 AND MIT",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC-BY-4.0",
  "ISC",
  "MIT",
  "MIT-0",
  "MPL-2.0",
  "OFL-1.1",
  "Unlicense",
  "(AFL-2.1 OR BSD-3-Clause)",
  "(MIT AND Zlib)",
]);
// Checked by hand: the package states no licence field, and its LICENSE file says this.
const BY_HAND = { unionfs: "Unlicense" };

const found = JSON.parse(readFileSync(0, "utf8"));
const refused = [];
let counted = 0;
for (const [licence, packages] of Object.entries(found)) {
  for (const { name } of packages) {
    counted++;
    if (!ALLOWED.has(BY_HAND[name] ?? licence)) refused.push(`${name}: ${licence}`);
  }
}
if (counted === 0) throw new Error("no packages were listed, so nothing was checked");
if (refused.length) {
  console.error(`licences not accepted:\n${refused.sort().join("\n")}`);
  process.exit(1);
}
console.log(`ok: ${counted} production dependencies, all accepted`);
