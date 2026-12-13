#!/usr/bin/env bash
# Download only the dedicated renderer COPY layer from the pinned Docker Hub index.
set -euo pipefail
image=nousresearch/hermes-agent
registry="https://registry-1.docker.io/v2/$image"
token=$(curl -fsS --retry 3 "https://auth.docker.io/token?service=registry.docker.io&scope=repository:$image:pull" | jq -er .token)
registry_get() {
  curl -fsSL --proto '=https' --retry 3 -H "Authorization: Bearer $token" \
    -H 'Accept: application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json' "$@"
}
fetch() {
  local type=$1 digest=$2 file=$3
  [[ $digest =~ ^sha256:[a-f0-9]{64}$ ]]
  registry_get "$registry/$type/$digest" -o "$file"
  echo "${digest#sha256:}  $file" | sha256sum --check --status
}

if [[ $# == 1 ]]; then
  [[ $1 =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
  registry_get -I "$registry/manifests/$1" | awk 'tolower($1)=="docker-content-digest:" {print $2}' | tr -d '\r'
  exit
fi
index=$1 arch=$2
[[ $arch == amd64 || $arch == arm64 ]]
fetch manifests "$index" index.json
manifest=$(jq -er --arg arch "$arch" '.manifests[] | select(.platform.os=="linux" and .platform.architecture==$arch) | .digest' index.json)
fetch manifests "$manifest" manifest.json
fetch blobs "$(jq -er .config.digest manifest.json)" config.json
path=opt/hermes/apps/desktop/dist-webapp
layer=$(jq -er --arg path "/$path" '[.history[] | select(.empty_layer != true)] | to_entries[] | select(.value.created_by | startswith("COPY \($path) \($path) ")) | .key' config.json)
[[ $layer =~ ^[0-9]+$ ]]
digest=$(jq -er ".layers[$layer].digest" manifest.json)
fetch blobs "$digest" layer.tar.gz
# Reject links, devices and special mode bits before tar can create or mask them.
tar --numeric-owner --quoting-style=escape -tvzf layer.tar.gz "$path/" > entries
if grep -Evq '^[-d]([r-][w-][x-]){3} ' entries; then exit 1; fi
mkdir dist
tar -xzf layer.tar.gz -C dist --strip-components=5 --no-same-owner --no-same-permissions "$path/"
unsafe=$(find dist \( ! -type f ! -type d -o -perm /7000 \) -print -quit)
test -z "$unsafe"
test -f dist/index.html
printf '%s manifest %s, Webapp layer %s\n' "$arch" "$manifest" "$digest" > provenance
