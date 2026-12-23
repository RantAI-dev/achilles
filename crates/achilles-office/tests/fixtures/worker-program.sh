#!/bin/sh
# Stands in for the server binary in the runner tests: `office-worker <task> [args]`. The result
# goes to descriptor 3, as the real program writes it.
task=$2
shift 2
case $task in
limits)
    ulimit -a >&3
    echo "cpu=$(ulimit -S -t)" >&3
    echo "cpuHard=$(ulimit -H -t)" >&3
    echo "addressSpace=$(ulimit -v)" >&3
    echo "core=$(ulimit -c)" >&3
    echo "coreHard=$(ulimit -H -c)" >&3
    echo "fileSize=$(ulimit -f)" >&3
    echo "fileSizeHard=$(ulimit -H -f)" >&3
    echo "oomScoreAdj=$(cat /proc/self/oom_score_adj)" >&3
    ;;
surroundings)
    env >&3
    echo "cwd=$(pwd)" >&3
    out=$(readlink "/proc/$$/fd/1")
    err=$(readlink "/proc/$$/fd/2")
    echo "stdout=$out" >&3
    echo "stderr=$err" >&3
    ;;
noise)
    echo "a line on standard output"
    echo "secret text of a cell" >&2
    printf result >&3
    echo "another line on standard output"
    ;;
echo) exec cat >&3 ;;
deaf) printf done >&3 ;;
zeros) exec head -c "$1" /dev/zero >&3 ;;
flood) exec cat /dev/zero >&3 ;;
spin) while :; do :; done ;;
signal) kill "-$1" $$ ;;
exit)
    printf partial >&3
    exit "$1"
    ;;
args) printf '%s\0' "$@" >&3 ;;
*) exit 70 ;;
esac
