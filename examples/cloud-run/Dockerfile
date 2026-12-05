# Experimental: bunc's sandbox runner HTTP server with the unkernel backend.
# Build from the repository root (see README.md in this directory):
#   docker build --platform linux/amd64 -f examples/cloud-run/Dockerfile -t IMAGE .
FROM docker.io/oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d
# unzip: scripts/unkernel-assets.ts extracts the guest Bun with it.
RUN apt-get update \
 && apt-get install -y --no-install-recommends unzip ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json bun.lock ./
# --production keeps the optional unkernel dependency and drops dev tools.
RUN bun install --frozen-lockfile --production
COPY src ./src
COPY scripts/unkernel-assets.ts ./scripts/unkernel-assets.ts
# Bake the guest files in: the backend never downloads at run time. The script
# checks the Debian image's and Bun's published SHA-256 digests.
RUN bun scripts/unkernel-assets.ts --output /opt/unkernel-assets \
 && ln -s "$(bun scripts/unkernel-assets.ts --output /opt/unkernel-assets --print image)" /opt/guest-image \
 && ln -s "$(bun scripts/unkernel-assets.ts --output /opt/unkernel-assets --print bun)" /opt/guest-bun \
 && chmod -R a+rX /opt/unkernel-assets
# The image's non-root user; it can write only /tmp (in memory on Cloud Run).
USER bun
EXPOSE 8080
ENTRYPOINT ["bun", "src/runtime.ts", "sandbox", "serve", "--experimental-sandbox", "--backend", "unkernel", \
  "--guest-image", "/opt/guest-image", "--guest-bun", "/opt/guest-bun", \
  "--results-dir", "/tmp/bunc-results", "--hostname", "0.0.0.0", "--port", "8080"]
# Extra flags, such as --allow-network, go in CMD (Cloud Run: --args).
CMD []
