#!/bin/sh
# Stands between a test and the real child. It says that it runs, waits to be let through and then
# is the real program. The test links it into a directory of its own, next to `real`. The runner
# lets a child write no file, so it says so with a link that names its process.
dir=$(dirname "$0")
ln -s "$$" "$dir/started" 2>/dev/null
while [ ! -e "$dir/go" ]; do sleep 0.01; done
# What the test wants to happen instead of the task.
if [ -e "$dir/fate" ]; then . "$dir/fate"; fi
exec "$dir/real" "$@"
