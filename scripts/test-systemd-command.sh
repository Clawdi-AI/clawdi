#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
bun_version="$(node -p 'const manager = require(process.argv[1]).packageManager; if (!/^bun@\d+\.\d+\.\d+$/.test(manager)) throw new Error("Expected packageManager to be bun@X.Y.Z"); manager.slice(4)' "$repo_root/package.json")"
fixture="$repo_root/packages/cli/tests/fixtures/runtime-official-installer-systemd/Dockerfile"
image="clawdi-systemd-command-test:local-$$"
container="clawdi-systemd-command-test-$$"
cleanup() {
	timeout --kill-after=5s 30s docker rm --force "$container" >/dev/null 2>&1 || true
	timeout --kill-after=5s 30s docker image rm "$image" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Reuse only the systemd stage; no agent packages, models or runtime installs.
# This stage needs no checkout build context.
# CI selects a docker-container builder; load images before docker run.
load_args=()
if [[ "${DOCKER_BUILD_LOAD:-0}" == "1" ]]; then
	load_args+=(--load)
fi
printf 'Building the systemd test image\n'
timeout --verbose --kill-after=15s 900s docker build --progress=plain --build-arg "BUN_VERSION=$bun_version" "${load_args[@]}" --target systemd --tag "$image" - < "$fixture"
printf 'Starting the systemd test container\n'
timeout --verbose --kill-after=15s 30s docker run --detach --privileged --cgroupns=private \
	--cpus=2 --memory=2g --pids-limit=256 --name "$container" \
	--tmpfs /run --tmpfs /run/lock --tmpfs /tmp:exec \
	--workdir /work "$image" >/dev/null
printf 'Waiting for systemd in the test container\n'
timeout --verbose --kill-after=15s 30s docker exec "$container" timeout --verbose 20 bash -c '
	controllers="$(cat /sys/fs/cgroup/cgroup.controllers)" || controllers="unavailable"
	if [[ " $controllers " != *" memory "* ]]; then
		printf "runtime-systemd requires Docker to delegate the cgroup v2 memory controller to the fixture. Available controllers: [%s]\n" "$controllers" >&2
		exit 1
	fi
	until systemctl show --property=Version >/dev/null 2>&1; do sleep 0.1; done
'
# Never mount the unfiltered checkout in the privileged fixture. Native command
# checks need no environment examples, so exclude all .env variants as well.
printf 'Copying repository inputs to the test container\n'
timeout --verbose --kill-after=15s 120s tar -C "$repo_root" \
	--exclude=.git --exclude=.paseo --exclude=.kamal \
	--exclude=.ssh --exclude=.aws --exclude=.kube --exclude=.gnupg \
	--exclude=.npmrc --exclude=.netrc --exclude=.clawdi.env \
	--exclude=.env --exclude='.env.*' --exclude='.envrc*' \
	--exclude=node_modules --exclude=.venv --exclude=__pycache__ --exclude='*.pyc' \
	--exclude=.pytest_cache --exclude=.ruff_cache --exclude=.turbo \
	--exclude=.output --exclude=.nitro --exclude=.tanstack --exclude='.vite*' \
	--exclude=test-results --exclude=playwright-report --exclude=coverage \
	--exclude=dist --exclude=dist-native --exclude=dist-release \
	--exclude='./backend/data' --exclude=tmp --exclude='*.log' --exclude='*.tsbuildinfo' \
	--exclude='.component-tools.*' --exclude='.provider-recovery-baseline.*' \
	-cf - . | timeout --verbose --kill-after=15s 120s docker exec --interactive "$container" tar -C /work -xf -
# A docker exec process in the container cgroup root can prevent systemd
# from enabling domain controllers for its child cgroups.
printf 'Starting the systemd test scope\n'
timeout --verbose --kill-after=15s 930s docker exec "$container" \
	systemd-run --scope --quiet --unit=clawdi-systemd-command-tests --property=TasksMax=256 \
	timeout --verbose 900 bash -euo pipefail -c '
	cd /work
	printf "Installing workspace dependencies for the systemd tests\n"
	bun install --frozen-lockfile --ignore-scripts --network-concurrency=16
	# Match the clean runner: subprocess-heavy files need separate Bun processes.
	for test_file in packages/cli/src/runtime/systemd.test.ts packages/cli/src/runtime/oom-protection.test.ts packages/cli/src/runtime/runtime-node-compile-cache.test.ts packages/cli/src/adapters/openclaw-runtime-user.test.ts packages/cli/src/runtime/persisted-step-revisions.test.ts packages/cli/tests/runtime-warm-egress.test.ts packages/cli/tests/runtime-warm-openclaw.test.ts packages/cli/tests/runtime-anonymous-egress-native.test.ts packages/cli/tests/e2e/daemon-systemd-user.e2e.test.ts; do
		CLAWDI_TEST_SYSTEMD_COMMAND=1 CLAWDI_TEST_OPENCLAW_REQUIRE_ROOT=1 timeout 60 bun test --isolate --max-concurrency=1 \
			--timeout=15000 "$test_file"
	done
'
