#!/bin/sh
# Regenerates everything in reports/. Needs .venv with CPython 3.12 and pydantic-monty (see README).
# Shards run in parallel; set SHARDS to suit the machine. The timing run goes last, on its own.
set -eu
SHARDS=${SHARDS:-6}
SEED=${SEED:-5000000}
npm run --silent build
rm -rf .cache && mkdir -p .cache reports
k=0
while [ $k -lt "$SHARDS" ]; do
  node bench/fuzz.mjs $((SEED + k * 5000)) 5000 .cache/fuzz-$k.json > .cache/log-f$k 2>&1 &
  k=$((k + 1))
done
wait
k=0
while [ $k -lt "$SHARDS" ]; do
  node bench/snapshots.mjs 40 $k "$SHARDS" > .cache/log-s$k 2>&1 &
  k=$((k + 1))
done
wait
node bench/merge.mjs
node bench/conformance.mjs
node bench/mutants.mjs
node bench/run_attacks.mjs
node bench/compare.mjs
