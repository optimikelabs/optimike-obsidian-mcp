#!/usr/bin/env bash
set -euo pipefail

log=$(mktemp)
trap 'rm -f -- "$log"' EXIT

max_attempts=3
transient_codes='EIDLETIMEOUT|ETIMEDOUT|ESOCKETTIMEDOUT|ERR_SOCKET_TIMEOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ETXTBSY|EBUSY|E5[0-9][0-9]'

for ((attempt = 1; attempt <= max_attempts; attempt++)); do
  printf 'npm ci attempt %s/%s\n' "$attempt" "$max_attempts"

  # Keep npm's normal cache freshness and lockfile integrity checks.
  if npm ci --no-audit --no-fund --color=false --loglevel=notice \
    --fetch-retries=1 --fetch-retry-mintimeout=1000 --fetch-retry-maxtimeout=5000 \
    --fetch-timeout=60000 2>&1 | tee "$log"; then
    exit 0
  else
    status=("${PIPESTATUS[@]}")
  fi

  # A failed log capture cannot be used to classify the install failure.
  if ((status[1] != 0)); then
    exit "${status[1]}"
  fi

  code=$(sed -nE 's/^npm (error|ERR!) code ([^[:space:]]+).*$/\2/p' "$log" | sed -n '1p')
  cause=$code
  if [[ $code == 1 ]]; then
    # npm can stream lifecycle stderr directly or prefix it with its own log level.
    cause=$(sed -nE "s/^(npm (error|ERR!) )?[[:blank:]]*code: ['\"](ETXTBSY|EBUSY)['\"],?[[:space:]]*$/\3/p" "$log" | sed -n '1p')
  fi

  if [[ ! $cause =~ ^($transient_codes)$ ]]; then
    printf 'npm ci failed (%s, exit %s). No retry.\n' "${code:-unknown error}" "${status[0]}" >&2
    exit "${status[0]}"
  fi
  if ((attempt == max_attempts)); then
    printf 'npm ci failed (%s, exit %s). Attempts exhausted.\n' "$cause" "${status[0]}" >&2
    exit "${status[0]}"
  fi

  delay=$((attempt * 5))
  printf 'npm ci failed (%s, exit %s). Retrying in %ss.\n' "$cause" "${status[0]}" "$delay" >&2
  sleep "$delay"
done
