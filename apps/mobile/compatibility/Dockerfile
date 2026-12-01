FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS bun
FROM node:24.22.3-bookworm@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623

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
