#!/bin/sh
# Starts the built image hardened like production, against a fake OpenAI API and a mock OpenID provider on
# loopback with dummy keys, runs the end-to-end OAuth/MCP/web checks, restarts it and verifies that grants and
# media persist in /data.
set -eu
: "${TEST_CONTAINER:?Required unique test container name}"
: "${TEST_IMAGE:?Required image tag}"
case "$TEST_CONTAINER" in openai-mcp-ci-*) ;; *) printf 'TEST_CONTAINER must start with openai-mcp-ci-\n' >&2; exit 1 ;; esac
FAKE_PORT=${FAKE_PORT:-18181}
OIDC_PORT=${OIDC_PORT:-19090}
STATE_FILE=$(mktemp)
node scripts/fake-openai.mjs "$FAKE_PORT" &
FAKE_PID=$!
node scripts/mock-oidc.mjs "$OIDC_PORT" &
OIDC_PID=$!
trap 'kill "$FAKE_PID" "$OIDC_PID" 2>/dev/null || true; rm -f "$STATE_FILE"' EXIT

wait_healthy() {
  for _ in $(seq 1 30); do
    if docker exec "$TEST_CONTAINER" node -e "fetch('http://127.0.0.1:8080/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" 2>/dev/null; then
      return 0
    fi
    sleep 1
  done
  printf 'openai-mcp did not become healthy\n' >&2
  docker logs "$TEST_CONTAINER" >&2 || true
  return 1
}

# A unique disposable volume; never an existing deployment volume. The container shares this job's
# network namespace so 127.0.0.1:8080 and the fake API are reachable from both sides.
docker run -d --name "$TEST_CONTAINER" --user 1000:1000 --read-only \
  --tmpfs /tmp:uid=1000,gid=1000,mode=1777 \
  --mount "type=volume,source=${TEST_CONTAINER}-data,destination=/data" \
  --memory 512m --cap-drop ALL --security-opt no-new-privileges:true \
  -e PUBLIC_URL=http://127.0.0.1:8080 \
  -e OIDC_ISSUER="http://127.0.0.1:$OIDC_PORT" \
  -e OIDC_CLIENT_ID=openai-dev \
  -e OIDC_CLIENT_SECRET=dev-secret \
  -e OPENAI_API_KEY=sk-not-a-real-key \
  -e OPENAI_BASE_URL="http://127.0.0.1:$FAKE_PORT/v1" \
  --network "container:$(hostname)" "$TEST_IMAGE" >/dev/null
wait_healthy

for file in /data/oauth.db /data/media.db /data/link.key; do
  [ "$(docker exec "$TEST_CONTAINER" stat -c '%a %u' "$file")" = "600 1000" ] || {
    printf '%s must be owner-only and owned by 1000\n' "$file" >&2
    exit 1
  }
done
if docker exec "$TEST_CONTAINER" touch /app/probe 2>/dev/null; then
  printf 'root filesystem is writable\n' >&2
  exit 1
fi

BASE_URL=http://127.0.0.1:8080 node scripts/e2e.mjs --save-state "$STATE_FILE"
BASE_URL=http://127.0.0.1:8080 node scripts/browser-consent.mjs
docker restart "$TEST_CONTAINER" >/dev/null
wait_healthy
BASE_URL=http://127.0.0.1:8080 node scripts/e2e.mjs --check-state "$STATE_FILE"

if docker logs "$TEST_CONTAINER" 2>&1 | grep -F -e "dev-secret" -e "sk-not-a-real-key" -e "e2e-secret-prompt" >/dev/null; then
  printf 'secrets or prompts appeared in the container log\n' >&2
  exit 1
fi
docker logs "$TEST_CONTAINER" 2>&1 | tail -n 20
printf 'container test passed\n'
