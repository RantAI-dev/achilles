#!/usr/bin/env bash
# The verdict of ci-required, the one check branch protection requires for the gate
# (.github/workflows/ci.yml). It passes only when the plan succeeded and every job the plan selected
# ended in success. A job the plan did not select may be skipped; one that ran and failed fails it.
#
#   scripts/ci-verdict.sh <plan result> <planned parts JSON> <job>=<result> ...
#
# Results are needs.<job>.result values: success, failure, cancelled or skipped. A selected part that
# no job runs, a selected job with no result, and a name that is not a part all fail it, so an
# omission never passes.
set -uo pipefail

# The job that runs each part of scripts/check.sh. A part added there needs a row here.
job_for_part() {
  case "$1" in
    web) echo web ;;
    rust) echo rust ;;
    contract) echo contract ;;
    deploy|wasm|vendor|repo) echo deploy-wasm-repo ;;
    *) return 1 ;;
  esac
}
known_jobs="web rust contract deploy-wasm-repo"

if [ "$#" -lt 2 ]; then
  echo "usage: scripts/ci-verdict.sh <plan result> <planned parts JSON> <job>=<result>..." >&2
  exit 2
fi
plan="$1" planned="$2"
shift 2

declare -A result=() selected=()
for arg in "$@"; do
  case "$arg" in
    *=*) result["${arg%%=*}"]="${arg#*=}" ;;
    *) echo "ci-verdict: '$arg' is not <job>=<result>" >&2; exit 2 ;;
  esac
done

fail=0
bad() { echo "ci-verdict: $*"; fail=1; }

[ "$plan" = success ] || bad "the plan did not succeed (result: $plan), so no part was checked"

if jq -e 'type == "array" and length > 0 and all(type == "string")' <<<"$planned" >/dev/null 2>&1; then
  # check.sh --plan always lists repo, so a plan without it is broken, whatever else it lists.
  jq -e 'index("repo") != null' <<<"$planned" >/dev/null 2>&1 \
    || bad "the plan does not list repo, which check.sh --plan always lists"
  while IFS= read -r part; do
    if job="$(job_for_part "$part")"; then selected["$job"]=1
    else bad "the plan selected '$part', and no job runs that part"; fi
  done < <(jq -r '.[]' <<<"$planned")
else
  bad "the planned parts are not a non-empty JSON list of names: $planned"
fi

for name in "${!result[@]}"; do
  case " $known_jobs " in *" $name "*) ;; *) bad "unknown job '$name'" ;; esac
done

jobs_line=""
for job in $known_jobs; do
  r="${result[$job]:-}"
  if [ -n "${selected[$job]:-}" ]; then
    case "$r" in
      success) ;;
      "") bad "job $job has no result, but the plan selected it" ;;
      *) bad "job $job ended $r, but the plan selected it" ;;
    esac
    jobs_line="$jobs_line $job=${r:-missing}"
  else
    case "$r" in
      failure|cancelled) bad "job $job ended $r, although the plan did not select it" ;;
    esac
  fi
done

if [ "$fail" -ne 0 ]; then
  echo "ci-verdict: FAIL"
  exit 1
fi
echo "ci-verdict: PASS (plan $plan;$jobs_line)"
