FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash ca-certificates git curl ripgrep file jq build-essential python3 python3-venv python3-pip \
    chromium-headless-shell fonts-noto-cjk && apt-get clean && rm -rf /var/lib/apt/lists/*
COPY shell.ts /opt/shell.ts
# A change job works on a disk volume here, which starts with this directory's owner.
RUN mkdir -p /work && chown node:node /work
ENV HOME=/work PATH=/work/venv/bin:/work/.local/bin:/work/node_modules/.bin:/usr/local/bin:/usr/bin:/bin \
    NPM_CONFIG_PREFIX=/work/.local HTTP_PROXY=http://gateway:3128 HTTPS_PROXY=http://gateway:3128 \
    http_proxy=http://gateway:3128 https_proxy=http://gateway:3128 NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1 \
    NODE_USE_ENV_PROXY=1
WORKDIR /work
USER node
ENTRYPOINT ["timeout", "--kill-after=5s", "1860s", "node", "/opt/shell.ts"]
