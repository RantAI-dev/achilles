# shellcheck shell=bash
# Helpers for scripts/contract.sh, kept apart so tests/scripts/contract_files_test.sh can source them.

# Names that create or drop a database in a contract test file. The helpers come from
# tests/contract/seed-fixtures.ts (freshDatabase, dropCreatedDatabases); the SQL covers a file that
# does it by hand. A new helper that creates a database must be added here by name.
contract_solo_pattern='CREATE DATABASE|DROP DATABASE|freshDatabase|dropCreatedDatabases'

# contract_is_solo <file>: true when the file must run alone, after the others.
contract_is_solo() { grep -Eq "$contract_solo_pattern" "$1"; }

# contract_count_fails <log>: the number of failed tests in a bun log; 0 when the log is missing,
# since the caller already reports a file without its log as failed.
contract_count_fails() {
  local n
  n="$(grep -c '^(fail)' "$1" 2>/dev/null)"
  echo "${n:-0}"
}

# contract_pg_binaries <file>: reads the JSON lines `cargo test --no-run --message-format=json`
# wrote to <file> and prints "<package directory><TAB><test executable>" for each test target built.
contract_pg_binaries() {
  jq -r 'select(.reason == "compiler-artifact" and .profile.test == true and .executable != null)
    | "\(.manifest_path | rtrimstr("/Cargo.toml"))\t\(.executable)"' "$1"
}
