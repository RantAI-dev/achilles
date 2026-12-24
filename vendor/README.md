# Copied code

Each folder here, apart from `sources/` and `patches/`, is a copy of an upstream Rust project: its
files as they are upstream, plus our patches. Each copy is a Cargo workspace of its own, with its own
`Cargo.lock`. Our formatter and lints do not run on it.

Never edit a copy without a patch file. `scripts/vendor-copy.sh` takes the patches off in a temporary
folder and compares every file with the hash list of upstream, and the gate fails on any difference.

| Path | What it is |
|---|---|
| `<copy>/` | The copied files, with our patches applied |
| `sources/<copy>.toml` | The description of the copy, see below |
| `sources/<copy>.sha256` | The SHA-256 of each copied file as it is upstream. `scripts/vendor-copy.sh --write` writes it |
| `patches/<copy>/NNNN-<topic>.patch` | Our changes, in the order they are applied. Paths start at the root of the copy |

## The description

```toml
upstream = "https://github.com/example/codec"
commit = "0123456789abcdef0123456789abcdef01234567"
version = "1.2.3"
licence = "MIT OR Apache-2.0"
left_out = [".github", "fuzz", "crates/codec/CHANGELOG.md"]
added = ["Cargo.lock"]
tests = true
features = ["conformance"]
security = "https://github.com/example/codec/security/advisories"
```

| Field | Meaning |
|---|---|
| `upstream` | Address of the repository. When the copy is one folder of it, the address of that folder |
| `commit` | The full upstream commit the files come from |
| `version` | The version upstream gives that commit |
| `licence` | The licence of the copied files. The licence and notice files themselves stay in the copy |
| `left_out` | Files and folders of upstream that we did not copy, `[]` for none |
| `added` | Files that are ours and not upstream's, `[]` for none. They have no hash, so review reads them. One may stand in for a file in `left_out`, such as a root manifest that names crates we did not copy |
| `tests` | `true` when `scripts/vendor-test.sh` runs the copy's tests |
| `features` | Optional. The Cargo features those tests need, `package/feature` when the root has no package |
| `optimise` | Optional. `false` builds the tests without optimisation, for code whose build takes longer than its tests. The default is `true` |
| `reason` | One line that says why the tests are off. Required with `tests = false` |
| `security` | Where upstream publishes security news |

An unknown field, a missing one or one of the wrong type fails the gate.

## Add a copy

1. Check out upstream at the commit. Copy the files to `vendor/<copy>/`. Leave out `.git*`, `.github`,
   `.cargo`, `rust-toolchain*`, `clippy.toml` and `rustfmt.toml`: they would change our build or our
   checks. Keep every licence, notice and attribution file.
2. If upstream has no `Cargo.lock`, make one and name it in `added`.
3. Write `sources/<copy>.toml`, then run `scripts/vendor-copy.sh --write <copy> <upstream folder>`.
4. Run `scripts/vendor-copy.sh` and `scripts/vendor-test.sh`.

## Patch a copy

1. Commit the copy without the change. Edit the files.
2. `git diff --relative=vendor/<copy>/ -- vendor/<copy> > vendor/patches/<copy>/0001-<topic>.patch`,
   with the next free number. A new file needs `git add -N` first.
3. Run `scripts/vendor-copy.sh`. Commit the edit and its patch together.

## Update a copy

1. Replace the folder with the files of the new commit, and change `commit` and `version`.
2. Run `scripts/vendor-copy.sh --write <copy> <upstream folder>`.
3. Apply the patches again in order with `git apply --directory=vendor/<copy>`. Write a patch anew when
   it no longer applies, and delete it when upstream has the change.
4. Run `scripts/vendor-copy.sh` and `scripts/vendor-test.sh`.

## Security fixes upstream

No check looks for them, and tools that read our `Cargo.lock` do not see that a copy is behind. Whoever
updates dependencies opens the `security` address of each copy and reads the upstream commits since
`commit`. A fix comes in as an update, or as a patch that names the upstream commit.
