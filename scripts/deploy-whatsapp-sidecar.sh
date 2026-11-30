#!/usr/bin/env bash
set -euo pipefail

readonly sidecar_service="clawdi-whatsapp-baileys"
readonly infra_service="clawdi-whatsapp-netns"
readonly tailscale_service="clawdi-whatsapp-tailscale"
readonly guard_service="clawdi-whatsapp-egress-guard"
readonly tailscale_image="tailscale/tailscale:v1.102.2@sha256:321ce041508c19079b57a28b6666c8d81ab0b08accc0a2585b3ab663d557ac24"
readonly whatsapp_host_root="/home/phala/clawdi-whatsapp"
readonly sidecar_state_dir="${whatsapp_host_root}/state"
readonly sidecar_run_dir="${whatsapp_host_root}/run"
readonly tailscale_state_dir="${whatsapp_host_root}/tailscale-state"
readonly guard_state_dir="${whatsapp_host_root}/egress-guard"
readonly tailscale_resolver_file="${whatsapp_host_root}/tailscale-resolv.conf"

validate_exit_node() {
	case "$1" in
		""|*[!A-Za-z0-9._:-]*) echo "invalid WhatsApp Tailscale exit node" >&2; exit 1 ;;
	esac
}

tailscale_config_revision() {
	printf '%s\n' \
		'registry.k8s.io/pause:3.10.2@sha256:f548e0e8e3dc1896ca956272154dde3314e8cc4fde0a57577ee9fa1c63f5baf4' \
		"${tailscale_image}" \
		'kernel-netns-ipv4-underlay-uid-killswitch-container-shell-readiness-writable-dns' \
		"$1" | sha256sum | cut -d ' ' -f 1
}

if [[ "${1:-}" == --print-tailscale-config-revision ]]; then
	[[ "$#" == 1 ]] || { echo "unexpected deployment helper arguments" >&2; exit 1; }
	validate_exit_node "${WHATSAPP_TAILSCALE_EXIT_NODE:-}"
	tailscale_config_revision "${WHATSAPP_TAILSCALE_EXIT_NODE}"
	exit 0
elif [[ "$#" != 0 ]]; then
	echo "unexpected deployment helper arguments" >&2
	exit 1
fi

readonly sidecar_image="ghcr.io/clawdi-ai/clawdi-whatsapp-baileys-sidecar:${DEPLOY_IMAGE_VERSION}"

remote_value() {
	kamal server exec "printf 'CLAWDI_VALUE=%s\\n' \"\$($1)\"" 2>/dev/null |
		sed -n 's/^.*CLAWDI_VALUE=//p' | tail -n 1 || true
}

container_field() {
	remote_value "docker container inspect --format '$1' '$2'"
}

container_netns_inode() {
	remote_value "docker exec '$1' stat -Lc %i /proc/self/ns/net"
}

validate_host_path() {
	local kind="$1" path="$2" expected_metadata="$3" predicate
	case "${kind}" in
		directory) predicate=-d ;;
		file) predicate=-f ;;
		*) echo "Invalid WhatsApp host path kind: ${kind}" >&2; exit 1 ;;
	esac
	case "${path}" in
		"${whatsapp_host_root}"/*) ;;
		*) echo "Refusing to validate an unexpected WhatsApp host path: ${path}" >&2; exit 1 ;;
	esac
	kamal server exec \
		"test ${predicate} '${path}' && \
		 test ! -L '${path}' && \
		 test \"\$(realpath -e '${path}')\" = '${path}' && \
		 test \"\$(stat -c '%u:%g:%a' '${path}')\" = '${expected_metadata}'"
}

infra_netns_inode() {
	remote_value "docker run --rm --network container:${infra_service} --read-only --cap-drop ALL --security-opt no-new-privileges:true --entrypoint stat ${tailscale_image} -Lc %i /proc/self/ns/net"
}

ensure_container_stopped() {
	local accessory="$1" service="$2" running
	running="$(container_field '{{.State.Running}}' "${service}")"
	if [[ "${running}" == true ]]; then
		kamal accessory stop "${accessory}"
		running="$(container_field '{{.State.Running}}' "${service}")"
		[[ "${running}" != true ]] || { echo "Failed to stop ${service}" >&2; exit 1; }
	elif [[ -n "${running}" && "${running}" != false ]]; then
		echo "Invalid running state for ${service}: ${running}" >&2
		exit 1
	fi
}

sidecar_healthcheck() {
	local session_id="${1:-}"
	kamal accessory exec whatsapp-baileys --reuse \
		"node /app/packages/whatsapp-baileys-sidecar/dist/healthcheck.js${session_id:+ ${session_id}}" \
		</dev/null >/dev/null 2>&1
}

probe_session_baseline() {
	local session_id="$1" attempt
	for attempt in 1 2 3; do
		if sidecar_healthcheck "${session_id}"; then
			return 0
		fi
		if [[ "${attempt}" != 3 ]]; then
			sleep 2
		fi
	done
	return 1
}

session_recovery_baseline_captured=false
recovery_session_ids=()
capture_session_recovery_baseline() {
	if [[ "${session_recovery_baseline_captured}" == true ]]; then
		return 0
	fi
	local postgres_output managed_session_ids session_id
	postgres_output="$(kamal accessory exec postgres --reuse \
		"psql -U clawdi -d clawdi -Atqc \"SELECT id::text FROM channel_accounts WHERE provider = 'whatsapp' AND visibility = 'public' AND user_id IS NULL AND status = 'active' AND archived_at IS NULL AND config->>'connection_mode' = 'baileys_managed' AND config->>'phone_number' ~ '^[1-9][0-9]{6,14}$' ORDER BY id\"")"
	managed_session_ids="$(printf '%s\n' "${postgres_output}" | grep -Eo '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}' | sort -u || true)"
	while IFS= read -r session_id; do
		[[ -n "${session_id}" ]] || continue
		# Without a running sidecar, keep the strict recovery gate for every session.
		if [[ "${sidecar_running}" != true ]] || probe_session_baseline "${session_id}"; then
			recovery_session_ids+=("${session_id}")
		else
			echo "WARNING: managed WhatsApp session ${session_id} was not healthy before restart; not gating deploy" >&2
		fi
	done <<< "${managed_session_ids}"
	session_recovery_baseline_captured=true
}

egress_enabled=false
if [[ "${WHATSAPP_TAILSCALE_EGRESS_ENABLED:-}" == true ]]; then
	egress_enabled=true
	validate_exit_node "${WHATSAPP_TAILSCALE_EXIT_NODE:-}"
	computed_tailscale_revision="$(tailscale_config_revision "${WHATSAPP_TAILSCALE_EXIT_NODE}")"
	if [[ -n "${WHATSAPP_TAILSCALE_CONFIG_REVISION:-}" && "${WHATSAPP_TAILSCALE_CONFIG_REVISION}" != "${computed_tailscale_revision}" ]]; then
		echo "WhatsApp Tailscale config revision does not match the deployment contract" >&2
		exit 1
	fi
	WHATSAPP_TAILSCALE_CONFIG_REVISION="${computed_tailscale_revision}"
	export WHATSAPP_TAILSCALE_CONFIG_REVISION
elif [[ -n "${WHATSAPP_TAILSCALE_EGRESS_ENABLED:-}" && "${WHATSAPP_TAILSCALE_EGRESS_ENABLED}" != false ]]; then
	echo "WHATSAPP_TAILSCALE_EGRESS_ENABLED must be exactly true or false/unset" >&2
	exit 1
fi

kamal accessory directories whatsapp-baileys
validate_host_path directory "${sidecar_state_dir}" "1000:1000:700"
validate_host_path directory "${sidecar_run_dir}" "1000:1000:770"

current_revision="$(container_field '{{ index .Config.Labels "io.clawdi.whatsapp-sidecar.deployment-revision" }}' "${sidecar_service}")"
actual_network="$(container_field '{{.HostConfig.NetworkMode}}' "${sidecar_service}")"
sidecar_running="$(container_field '{{.State.Running}}' "${sidecar_service}")"
desired_network=bridge
infra_id=""
if [[ "${egress_enabled}" == true ]]; then
	infra_id="$(container_field '{{.Id}}' "${infra_service}")"
	desired_network="container:${infra_id}"
fi
sidecar_needs_reboot=false
[[ "${current_revision}" == "${SIDECAR_REVISION}" ]] || sidecar_needs_reboot=true
[[ "${actual_network}" == "${desired_network}" ]] || sidecar_needs_reboot=true
[[ "${sidecar_running}" == true ]] || sidecar_needs_reboot=true

if [[ "${egress_enabled}" == true ]]; then
	# Kamal's standard Docker network is the only underlay. Keep it IPv4-only so
	# the UID firewall below covers every possible direct egress interface;
	# Tailscale continues to provide both IPv4 and IPv6 on tailscale0.
	kamal server exec \
		"test \"\$(docker network inspect --format '{{.EnableIPv6}}' kamal)\" = false"

	# A sidecar left on bridge by a previous disabled release must lose direct
	# egress before preparing the guarded Tailscale namespace.
	if [[ "${actual_network}" != "${desired_network}" ]]; then
		capture_session_recovery_baseline
		ensure_container_stopped whatsapp-baileys "${sidecar_service}"
	fi
	kamal accessory directories whatsapp-tailscale
	kamal accessory directories whatsapp-egress-guard
	validate_host_path directory "${tailscale_state_dir}" "1000:1000:700"
	validate_host_path directory "${guard_state_dir}" "1000:1000:700"
	kamal server exec \
		"test ! -L '${tailscale_resolver_file}' && \
		 resolver_tmp=\$(mktemp '${whatsapp_host_root}/.tailscale-resolv.conf.XXXXXX') && \
		 { printf 'nameserver 100.100.100.100\\noptions timeout:2 attempts:2\\n' > \"\$resolver_tmp\" && \
		 chmod 600 \"\$resolver_tmp\" && \
		 mv -T \"\$resolver_tmp\" '${tailscale_resolver_file}'; } || \
		 { rm -f -- \"\$resolver_tmp\"; exit 1; }"
	validate_host_path file "${tailscale_resolver_file}" "1000:1000:600"

	infra_revision="$(container_field '{{ index .Config.Labels "io.clawdi.whatsapp-netns.config-revision" }}' "${infra_service}")"
	infra_running="$(container_field '{{.State.Running}}' "${infra_service}")"
	if [[ "${infra_revision}" != "${WHATSAPP_TAILSCALE_CONFIG_REVISION}" || "${infra_running}" != true ]]; then
		# Docker does not propagate an owner netns restart to joined containers.
		# Stop every consumer before replacing the namespace owner.
		capture_session_recovery_baseline
		ensure_container_stopped whatsapp-baileys "${sidecar_service}"
		ensure_container_stopped whatsapp-egress-guard "${guard_service}"
		ensure_container_stopped whatsapp-tailscale "${tailscale_service}"
		kamal accessory reboot whatsapp-netns
		sidecar_needs_reboot=true
	fi

	infra_id="$(container_field '{{.Id}}' "${infra_service}")"
	[[ "${infra_id}" =~ ^[0-9a-f]{64}$ ]] || { echo "WhatsApp infra container ID is unavailable" >&2; exit 1; }
	desired_network="container:${infra_id}"
	infra_inode="$(infra_netns_inode)"
	[[ "${infra_inode}" =~ ^[0-9]+$ ]] || { echo "WhatsApp infra network namespace is unavailable" >&2; exit 1; }
	tailscale_revision="$(container_field '{{ index .Config.Labels "io.clawdi.whatsapp-egress.config-revision" }}' "${tailscale_service}")"
	tailscale_network="$(container_field '{{.HostConfig.NetworkMode}}' "${tailscale_service}")"
	tailscale_inode="$(container_netns_inode "${tailscale_service}")"
	if [[ "${tailscale_revision}" != "${WHATSAPP_TAILSCALE_CONFIG_REVISION}" || "${tailscale_network}" != "${desired_network}" || "${tailscale_inode}" != "${infra_inode}" ]]; then
		kamal accessory reboot whatsapp-tailscale
	fi

	tailscale_ready=false
	for _attempt in $(seq 1 24); do
		if kamal accessory exec whatsapp-tailscale --reuse \
			"/bin/sh -ceu 'ip link show tailscale0 >/dev/null; tailscale status --json | grep -Eq \"\\\"BackendState\\\"[[:space:]]*:[[:space:]]*\\\"Running\\\"\"'" \
			>/dev/null 2>&1; then
			tailscale_ready=true
			break
		fi
		sleep 5
	done
	[[ "${tailscale_ready}" == true ]] || { echo "WhatsApp Tailscale kernel interface failed readiness" >&2; exit 1; }
	[[ "$(container_field '{{.HostConfig.NetworkMode}}' "${tailscale_service}")" == "${desired_network}" ]] || { echo "Tailscale network owner drifted" >&2; exit 1; }
	[[ "$(container_netns_inode "${tailscale_service}")" == "${infra_inode}" ]] || { echo "Tailscale network namespace drifted" >&2; exit 1; }

	guard_revision="$(container_field '{{ index .Config.Labels "io.clawdi.whatsapp-egress.config-revision" }}' "${guard_service}")"
	guard_network="$(container_field '{{.HostConfig.NetworkMode}}' "${guard_service}")"
	guard_inode="$(container_netns_inode "${guard_service}")"
	if [[ "${guard_revision}" != "${WHATSAPP_TAILSCALE_CONFIG_REVISION}" || "${guard_network}" != "${desired_network}" || "${guard_inode}" != "${infra_inode}" ]]; then
		kamal accessory reboot whatsapp-egress-guard
	fi
	guard_ready=false
	for _attempt in $(seq 1 12); do
		if kamal accessory exec whatsapp-egress-guard --reuse \
			"/bin/sh -ceu 'iptables -C OUTPUT -m owner --uid-owner 1000 -j CLAWDI_WA_EGRESS; \
			 iptables -C CLAWDI_WA_EGRESS -o tailscale0 -j ACCEPT; \
			 iptables -C CLAWDI_WA_EGRESS -j REJECT; \
			 test -f /guard/network-namespace.ready; \
			 test ! -L /guard/network-namespace.ready; \
			 test \"\$(stat -c %a /guard/network-namespace.ready)\" = 644'" \
			>/dev/null 2>&1; then
			guard_ready=true
			break
		fi
		sleep 2
	done
	[[ "${guard_ready}" == true ]] || { echo "WhatsApp UID egress guard failed readiness" >&2; exit 1; }
	[[ "$(container_field '{{.HostConfig.NetworkMode}}' "${guard_service}")" == "${desired_network}" ]] || { echo "Egress guard network owner drifted" >&2; exit 1; }
	[[ "$(container_netns_inode "${guard_service}")" == "${infra_inode}" ]] || { echo "Egress guard network namespace drifted" >&2; exit 1; }

	[[ "$(container_netns_inode "${sidecar_service}")" == "${infra_inode}" ]] || sidecar_needs_reboot=true
fi

if [[ "${sidecar_needs_reboot}" == true ]]; then
	capture_session_recovery_baseline
	kamal accessory reboot whatsapp-baileys
	kamal server exec \
		"test \"\$(docker container inspect --format '{{.Config.Image}}' '${sidecar_service}')\" = '${sidecar_image}'"
fi

if [[ "${egress_enabled}" == true ]]; then
	infra_inode="$(infra_netns_inode)"
	actual_network="$(container_field '{{.HostConfig.NetworkMode}}' "${sidecar_service}")"
	[[ "${actual_network}" == "${desired_network}" ]] || { echo "Baileys network owner drifted" >&2; exit 1; }
	[[ "$(container_netns_inode "${sidecar_service}")" == "${infra_inode}" ]] || { echo "Baileys network namespace drifted" >&2; exit 1; }
fi

ready=false
for _attempt in $(seq 1 30); do
	if sidecar_healthcheck; then
		ready=true
		break
	fi
	sleep 2
done
[[ "${ready}" == true ]] || { echo "WhatsApp sidecar failed readiness" >&2; exit 1; }

for session_id in "${recovery_session_ids[@]}"; do
	recovered=false
	for _attempt in $(seq 1 30); do
		if sidecar_healthcheck "${session_id}"; then
			recovered=true
			break
		fi
		sleep 2
	done
	[[ "${recovered}" == true ]] || { echo "Managed WhatsApp session failed post-restart recovery: ${session_id}" >&2; exit 1; }
done
