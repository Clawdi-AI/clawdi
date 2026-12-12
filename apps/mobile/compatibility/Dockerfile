FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS bun
FROM node:24.23.0-bookworm@sha256:9a870218441ce75f25e49dff2ab2a8eefd47004b77da810b4b51986adf4cffcc

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

ENV HOME=/tmp/home \
	BUN_INSTALL_CACHE_DIR=/tmp/bun-cache \
	EXPO_NO_TELEMETRY=1 \
	CI=1 \
	GOMAXPROCS=2

WORKDIR /work
RUN chown 1000:1000 /work
USER 1000:1000
ENTRYPOINT ["bash", "/probe/container.sh"]
