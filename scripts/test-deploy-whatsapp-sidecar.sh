#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf -- "${tmp}"' EXIT
export HEALTHY_SESSION_ID=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa
export UNHEALTHY_SESSION_ID=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb
mkdir -p "${tmp}/bin"
cat > "${tmp}/bin/kamal" <<'FAKE'
#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${FAKE_LOG}"
case "$*" in
 *"docker network inspect --format '{{.EnableIPv6}}' kamal"*)
   [[ "${SCENARIO}" == ipv6_underlay ]] && exit 1 || : ;;
 *"accessory stop whatsapp-baileys"*)
   [[ "${SCENARIO}" == stop_failure ]] && exit 1
   [[ "${SCENARIO}" == stop_still_running ]] || touch "${FAKE_LOG}.sidecar-stopped" ;;
 *"accessory stop whatsapp-egress-guard"*) touch "${FAKE_LOG}.guard-stopped" ;;
 *"accessory stop whatsapp-tailscale"*) touch "${FAKE_LOG}.tailscale-stopped" ;;
 *"accessory reboot whatsapp-tailscale"*) touch "${FAKE_LOG}.tailscale-rebooted" ;;
 *"accessory reboot whatsapp-egress-guard"*) touch "${FAKE_LOG}.guard-rebooted" ;;
 *"accessory reboot whatsapp-baileys"*) touch "${FAKE_LOG}.sidecar-rebooted" ;;
 *"whatsapp-sidecar.deployment-revision"*)
   case "${SCENARIO}" in
     transition|recovery_failure) echo CLAWDI_VALUE=old ;;
     *) echo "CLAWDI_VALUE=${SIDECAR_REVISION}" ;;
   esac ;;
 *"whatsapp-netns.config-revision"*)
   [[ "${SCENARIO}" == transition ]] && echo CLAWDI_VALUE=old || echo "CLAWDI_VALUE=${WHATSAPP_TAILSCALE_CONFIG_REVISION}" ;;
 *"whatsapp-egress.config-revision"*) echo "CLAWDI_VALUE=${WHATSAPP_TAILSCALE_CONFIG_REVISION}" ;;
 *"docker container inspect --format '{{.Id}}'"*) echo CLAWDI_VALUE=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ;;
 *"HostConfig.NetworkMode"*)
   if [[ "$*" != *"clawdi-whatsapp-baileys"* ]]; then
     echo CLAWDI_VALUE=container:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
   elif [[ -f "${FAKE_LOG}.sidecar-rebooted" && "${SCENARIO}" != disable && "${SCENARIO}" != stopped_disabled ]]; then
     echo CLAWDI_VALUE=container:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
   else
     case "${SCENARIO}" in
       reenable|stop_failure|stop_still_running|stopped_disabled) echo CLAWDI_VALUE=bridge ;;
       disable) echo CLAWDI_VALUE=container:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ;;
       *) echo CLAWDI_VALUE=container:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ;;
     esac
   fi ;;
 *"State.Running"*"clawdi-whatsapp-baileys"*)
   if [[ -f "${FAKE_LOG}.sidecar-stopped" || "${SCENARIO}" == stopped_enabled || "${SCENARIO}" == stopped_disabled ]]; then
     echo CLAWDI_VALUE=false
   else
     echo CLAWDI_VALUE=true
   fi ;;
 *"State.Running"*"clawdi-whatsapp-egress-guard"*)
   [[ -f "${FAKE_LOG}.guard-stopped" ]] && echo CLAWDI_VALUE=false || echo CLAWDI_VALUE=true ;;
 *"State.Running"*"clawdi-whatsapp-tailscale"*)
   [[ -f "${FAKE_LOG}.tailscale-stopped" ]] && echo CLAWDI_VALUE=false || echo CLAWDI_VALUE=true ;;
 *"State.Running"*) echo CLAWDI_VALUE=true ;;
 *"docker exec"*"clawdi-whatsapp-tailscale"*"stat -Lc %i /proc/self/ns/net"*)
   if [[ -f "${FAKE_LOG}.tailscale-stopped" && ! -f "${FAKE_LOG}.tailscale-rebooted" ]]; then
     echo CLAWDI_VALUE=
   elif [[ "${SCENARIO}" == namespace_drift && ! -f "${FAKE_LOG}.tailscale-rebooted" ]]; then
     echo CLAWDI_VALUE=666
   else
     echo CLAWDI_VALUE=777
   fi ;;
 *"docker exec"*"clawdi-whatsapp-egress-guard"*"stat -Lc %i /proc/self/ns/net"*)
   [[ -f "${FAKE_LOG}.guard-stopped" && ! -f "${FAKE_LOG}.guard-rebooted" ]] && echo CLAWDI_VALUE= || echo CLAWDI_VALUE=777 ;;
 *"docker exec"*"stat -Lc %i /proc/self/ns/net"*) echo CLAWDI_VALUE=777 ;;
 *"docker run --rm --network container:clawdi-whatsapp-netns"*"--entrypoint stat"*) echo CLAWDI_VALUE=777 ;;
 *"psql"*)
   case "${SCENARIO}" in
     transition|reenable|disable) printf '%s\n' "${HEALTHY_SESSION_ID}" "${UNHEALTHY_SESSION_ID}" ;;
     recovery_failure|stopped_enabled) printf '%s\n' "${HEALTHY_SESSION_ID}" ;;
   esac ;;
 *"healthcheck.js ${UNHEALTHY_SESSION_ID}") exit 1 ;;
 *"healthcheck.js ${HEALTHY_SESSION_ID}")
   # Simulate an exec client that reads stdin. It must never consume a session ID.
   IFS= read -r -t 1 _ || true
   if [[ "${SCENARIO}" == recovery_failure ]]; then
     [[ ! -f "${FAKE_LOG}.sidecar-rebooted" ]] || exit 1
     if [[ ! -f "${FAKE_LOG}.baseline-failed-once" ]]; then
       touch "${FAKE_LOG}.baseline-failed-once"
       exit 1
     fi
   fi
   if [[ -f "${FAKE_LOG}.sidecar-stopped" && ! -f "${FAKE_LOG}.sidecar-rebooted" ]]; then
     exit 1
   fi ;;
esac
FAKE
chmod +x "${tmp}/bin/kamal"
printf '#!/usr/bin/env bash\nexit 0\n' > "${tmp}/bin/sleep"
chmod +x "${tmp}/bin/sleep"

revision="$(
	WHATSAPP_TAILSCALE_EXIT_NODE=exit.test \
		"$root/scripts/deploy-whatsapp-sidecar.sh" --print-tailscale-config-revision
)"
[[ "${revision}" =~ ^[0-9a-f]{64}$ ]]

run() {
	local scenario="$1" enabled="$2" log="${tmp}/$1.log"
	SCENARIO="$scenario" FAKE_LOG="$log" PATH="${tmp}/bin:$PATH" \
		SIDECAR_REVISION=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
		DEPLOY_IMAGE_VERSION=0123456789abcdef0123456789abcdef01234567 \
		WHATSAPP_TAILSCALE_EGRESS_ENABLED="$enabled" WHATSAPP_TAILSCALE_EXIT_NODE=exit.test \
		"$root/scripts/deploy-whatsapp-sidecar.sh" >/dev/null 2>"${log}.stderr" || {
		cat "${log}.stderr" >&2
		return 1
	}
	echo "$log"
}

run_failure() {
	local scenario="$1" log="${tmp}/$1.log"
	if SCENARIO="$scenario" FAKE_LOG="$log" PATH="${tmp}/bin:$PATH" \
		SIDECAR_REVISION=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
		DEPLOY_IMAGE_VERSION=0123456789abcdef0123456789abcdef01234567 \
		WHATSAPP_TAILSCALE_EGRESS_ENABLED=true WHATSAPP_TAILSCALE_EXIT_NODE=exit.test \
		"$root/scripts/deploy-whatsapp-sidecar.sh" >/dev/null 2>"${log}.stderr"; then
		echo "expected ${scenario} to fail" >&2
		exit 1
	fi
	echo "$log"
}

check_mixed_recovery() {
	local log="$1" first_disruption ready
	local -a healthy_probes
	first_disruption="$(grep -n -m 1 -E 'accessory (stop|reboot) whatsapp-baileys' "$log" | cut -d: -f1)"
	ready="$(grep -n 'healthcheck.js$' "$log" | cut -d: -f1)"
	mapfile -t healthy_probes < <(grep -n "healthcheck.js ${HEALTHY_SESSION_ID}$" "$log" | cut -d: -f1)
	[[ "${#healthy_probes[@]}" == 2 ]]
	[[ "${healthy_probes[0]}" -lt "$first_disruption" && "${healthy_probes[1]}" -gt "$ready" ]]
	[[ "$(grep -c "healthcheck.js ${UNHEALTHY_SESSION_ID}$" "$log")" == 3 ]]
	grep -Fxq "WARNING: managed WhatsApp session ${UNHEALTHY_SESSION_ID} was not healthy before restart; not gating deploy" "${log}.stderr"
}

transition="$(run transition true)"
check_mixed_recovery "$transition"
infra="$(grep -n 'accessory reboot whatsapp-netns' "$transition" | cut -d: -f1)"
tailscale="$(grep -n 'accessory reboot whatsapp-tailscale' "$transition" | tail -n 1 | cut -d: -f1)"
guard="$(grep -n 'accessory reboot whatsapp-egress-guard' "$transition" | tail -n 1 | cut -d: -f1)"
sidecar="$(grep -n 'accessory reboot whatsapp-baileys' "$transition" | tail -n 1 | cut -d: -f1)"
[[ "$infra" -lt "$tailscale" && "$tailscale" -lt "$guard" ]]
test "$guard" -lt "$sidecar"
grep -q 'accessory stop whatsapp-baileys' "$transition"
grep -q 'iptables -C OUTPUT -m owner --uid-owner 1000' "$transition"
grep -q "docker network inspect --format '{{.EnableIPv6}}' kamal" "$transition"
grep -q "/bin/sh -ceu 'ip link show tailscale0" "$transition"
[[ "$(grep -c 'ip6tables' "$transition")" == 0 ]]
grep -q "stat -c '%u:%g:%a' '/home/phala/clawdi-whatsapp/tailscale-state'" "$transition"
grep -q "stat -c '%u:%g:%a' '/home/phala/clawdi-whatsapp/egress-guard'" "$transition"
grep -q "mktemp '/home/phala/clawdi-whatsapp/.tailscale-resolv.conf.XXXXXX'" "$transition"
grep -q "stat -c '%u:%g:%a' '/home/phala/clawdi-whatsapp/tailscale-resolv.conf'" "$transition"
grep -q 'test ! -L /guard/network-namespace.ready' "$transition"

reenable="$(run reenable true)"
check_mixed_recovery "$reenable"
stop="$(grep -n 'accessory stop whatsapp-baileys' "$reenable" | head -n 1 | cut -d: -f1)"
guard_ready="$(grep -n 'iptables -C OUTPUT -m owner --uid-owner 1000' "$reenable" | cut -d: -f1)"
reboot="$(grep -n 'accessory reboot whatsapp-baileys' "$reenable" | cut -d: -f1)"
[[ "$stop" -lt "$guard_ready" && "$guard_ready" -lt "$reboot" ]]
[[ "$(grep -c 'accessory reboot whatsapp-netns' "$reenable")" == 0 ]]

stop_failure="$(run_failure stop_failure)"
grep -q 'accessory stop whatsapp-baileys' "$stop_failure"
stop_still_running="$(run_failure stop_still_running)"
grep -q 'accessory stop whatsapp-baileys' "$stop_still_running"
ipv6_underlay="$(run_failure ipv6_underlay)"
grep -q "docker network inspect --format '{{.EnableIPv6}}' kamal" "$ipv6_underlay"
[[ "$(grep -c 'accessory stop whatsapp-baileys' "$ipv6_underlay")" == 0 ]]

steady="$(run steady true)"
[[ "$(grep -c 'accessory reboot whatsapp-baileys' "$steady")" == 0 ]]
[[ "$(grep -c 'psql' "$steady")" == 0 ]]

disable="$(run disable false)"
check_mixed_recovery "$disable"
grep -q 'accessory reboot whatsapp-baileys' "$disable"

stopped_enabled="$(run stopped_enabled true)"
grep -q 'accessory reboot whatsapp-baileys' "$stopped_enabled"
[[ "$(grep -c "healthcheck.js ${HEALTHY_SESSION_ID}$" "$stopped_enabled")" == 1 ]]
stopped_reboot="$(grep -n 'accessory reboot whatsapp-baileys' "$stopped_enabled" | cut -d: -f1)"
stopped_probe="$(grep -n "healthcheck.js ${HEALTHY_SESSION_ID}$" "$stopped_enabled" | cut -d: -f1)"
[[ "$stopped_probe" -gt "$stopped_reboot" ]]
stopped_disabled="$(run stopped_disabled false)"
grep -q 'accessory reboot whatsapp-baileys' "$stopped_disabled"

recovery_failure="$(run_failure recovery_failure)"
[[ "$(grep -c "healthcheck.js ${HEALTHY_SESSION_ID}$" "$recovery_failure")" == 32 ]]
grep -Fxq "Managed WhatsApp session failed post-restart recovery: ${HEALTHY_SESSION_ID}" "${recovery_failure}.stderr"

namespace_drift="$(run namespace_drift true)"
grep -q 'accessory reboot whatsapp-tailscale' "$namespace_drift"
[[ "$(grep -c '/proc/[0-9].*/ns/net' "$namespace_drift")" == 0 ]]
