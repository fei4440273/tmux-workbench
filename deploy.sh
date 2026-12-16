#!/usr/bin/env bash
set -euo pipefail
cd -P -- "$(dirname -- "$0")"
./workbench verify
./workbench check
exec ./web start
