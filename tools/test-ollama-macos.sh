#!/bin/bash
set -euo pipefail

work=$(mktemp -d "${RUNNER_TEMP:?}/ollama-smoke.XXXXXX")
archive="$work/ollama-darwin.tgz"
curl --fail --silent --show-error --location --retry 3 --max-time 180 \
  https://github.com/ollama/ollama/releases/download/v0.40.18/ollama-darwin.tgz -o "$archive"
printf '%s  %s\n' 015261f434d31d7f0781f8ba6b59cc8e1f70ecb562a4e6db44dfdd5e02f7e562 "$archive" | shasum -a 256 -c
tar -xzf "$archive" -C "$work"
lipo "$work/ollama" -verify_arch "$(uname -m)"

export OLLAMA_HOST=127.0.0.1:11434 OLLAMA_NO_CLOUD=1 OLLAMA_MODELS="$work/models"
export WAP_OLLAMA_SMOKE_MODEL=qwen2.5:0.5b
"$work/ollama" serve >"$work/server.log" 2>&1 &
server=$!
trap 'status=$?; kill "$server" 2>/dev/null || true; if [[ $status != 0 ]]; then cat "$work/server.log"; fi' EXIT
for attempt in {1..30}; do
  kill -0 "$server"
  if curl --noproxy '*' -fsS --max-time 2 "http://$OLLAMA_HOST/api/version" >/dev/null 2>&1; then break; fi
  sleep 1
done
curl --noproxy '*' -fsS --max-time 2 "http://$OLLAMA_HOST/api/version"
cargo test --locked --lib --manifest-path desktop/src-tauri/Cargo.toml \
  ollama::tests::ollama_loopback_generates_real_reply -- --ignored --exact
