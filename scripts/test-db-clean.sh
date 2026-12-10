#!/usr/bin/env bash
# Lists, or with --drop removes, the migrated test templates (achilles_tmpl_<md5>) and the build
# leftovers (achilles_tmpl_<md5>_b_<8 hex>) on the PostgreSQL server that TEST_DATABASE_URL names.
# Old templates stay until someone drops them, and a killed build leaves its `_b_` database behind.
#
#   scripts/test-db-clean.sh                 list what --drop would remove
#   scripts/test-db-clean.sh --drop          drop each listed database (DROP ... WITH (FORCE))
#   scripts/test-db-clean.sh --match REGEX   list or drop the achilles_tmpl_ databases whose
#                                            names also match REGEX
#
# Run it only while no test gate uses that PostgreSQL server: a running test that copies a
# template fails when its template is dropped. The next test run rebuilds the current template in
# a few seconds. Needs only bun and TEST_DATABASE_URL; it never prints the URL.
set -euo pipefail

drop=0
match='^achilles_tmpl_'
while [ $# -gt 0 ]; do
  case "$1" in
    --drop) drop=1 ;;
    --match)
      [ $# -ge 2 ] || { echo "test-db-clean: --match needs a regex" >&2; exit 2; }
      match="$2"
      shift
      ;;
    -h|--help) awk 'NR == 1 { next } /^#/ { print; next } { exit }' "$0"; exit 0 ;;
    *) echo "usage: scripts/test-db-clean.sh [--drop] [--match REGEX]" >&2; exit 2 ;;
  esac
  shift
done
: "${TEST_DATABASE_URL:?test-db-clean: TEST_DATABASE_URL must be set}"

DROP="$drop" MATCH="$match" bun -e '
const { SQL } = require("bun");
const drop = process.env.DROP === "1";
// bun -e swallows a synchronous error thrown outside any handler (exit 0, no output), so the
// regex must be built inside a try: a bad --match is a usage error, like the other exit-2 paths.
let pattern;
try {
  pattern = new RegExp(process.env.MATCH);
} catch (err) {
  console.error(
    "test-db-clean: --match " + JSON.stringify(process.env.MATCH) + " is not a valid regex: " + err.message
  );
  process.exit(2);
}
const sql = new SQL(process.env.TEST_DATABASE_URL);
(async () => {
  try {
    const rows = await sql`SELECT datname::text AS name FROM pg_database ORDER BY datname`;
    // A selected name always starts with achilles_tmpl_: --match only narrows inside this set,
    // so no --drop can reach postgres, template0, template1 or a test database.
    const names = rows
      .map((row) => row.name)
      .filter((name) => name.startsWith("achilles_tmpl_") && pattern.test(name));
    if (names.length === 0) {
      console.log("test-db-clean: no achilles_tmpl_ database matches " + process.env.MATCH);
      return;
    }
    for (const name of names) {
      if (name.includes("\"")) throw new Error("refusing a database name with a double quote");
      if (!drop) {
        console.log("would drop " + name);
        continue;
      }
      await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      console.log("dropped " + name);
    }
    console.log(`test-db-clean: ${names.length} matching ${drop ? "dropped" : "listed (dry run, add --drop)"}`);
  } finally {
    await sql.close();
  }
})().catch((err) => {
  console.error("test-db-clean: " + err.message);
  process.exit(1);
});
'
