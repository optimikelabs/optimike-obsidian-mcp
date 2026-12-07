#!/usr/bin/env bash
# The default Windows temp folder sits on the runner system disk (C:), about ten
# times slower than the work disk (D:) that holds RUNNER_TEMP and the workspace.
# Later steps of the job read TEMP and TMP from GITHUB_ENV.
set -euo pipefail
target="$RUNNER_TEMP/tmp"
mkdir -p "$target"
native="$(cygpath -w "$target")"
{
  printf 'TEMP=%s\n' "$native"
  printf 'TMP=%s\n' "$native"
} >> "$GITHUB_ENV"
echo "TEMP and TMP now point at $native"
