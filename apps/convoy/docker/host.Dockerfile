# Convoy as a server host: the desktop app itself, on a virtual display.
#
# The queue, reviews, hibernation and automations are driven by the app's own
# window, so the host runs the real app rather than a reduced daemon. Xvfb
# gives it a screen nobody looks at; Convoy Remote is how it is driven.
#
# Build from the repository root:
#   docker build -f apps/convoy/docker/host.Dockerfile -t convoy-host .

FROM rust:1-bookworm AS build
RUN apt-get update \
 && apt-get install --no-install-recommends -y \
      libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev \
      libsoup-3.0-dev libjavascriptcoregtk-4.1-dev \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=node:22-bookworm-slim /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

WORKDIR /src
COPY apps/linux/Cargo.toml apps/linux/Cargo.lock apps/linux/
COPY apps/linux/crates/convoy-core apps/linux/crates/convoy-core
COPY crates/convoy-remote crates/convoy-remote
COPY apps/convoy apps/convoy
WORKDIR /src/apps/convoy
RUN npm ci
# No bundle: the container runs the binary itself.
RUN npm run tauri build -- --no-bundle \
 && cp src-tauri/target/release/convoy-tauri /usr/local/bin/convoy

FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install --no-install-recommends -y \
      libwebkit2gtk-4.1-0 libgtk-3-0 librsvg2-2 xvfb xauth dbus dbus-x11 \
      git openssh-client ca-certificates curl ripgrep tini fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*
# The agents. A rebuild updates them.
RUN npm install -g @anthropic-ai/claude-code @openai/codex && npm cache clean --force
COPY --from=build /usr/local/bin/convoy /usr/local/bin/convoy
COPY apps/convoy/docker/host-entrypoint.sh /usr/local/bin/convoy-host

# The home holds everything that must outlive the container: the workspace,
# the agents' logins and the projects. node's image already has uid 1000.
RUN usermod --login convoy --move-home --home /home/convoy node \
 && groupmod --new-name convoy node \
 && mkdir -p /home/convoy/projects && chown -R convoy:convoy /home/convoy \
 && mkdir -m 1777 -p /tmp/.X11-unix
USER convoy
WORKDIR /home/convoy
VOLUME /home/convoy

# Software rendering: there is no GPU, and nobody watches the screen.
ENV DISPLAY=:99 \
    WEBKIT_DISABLE_COMPOSITING_MODE=1 \
    LIBGL_ALWAYS_SOFTWARE=1 \
    NO_AT_BRIDGE=1 \
    CONVOY_HEADLESS=1

ENTRYPOINT ["tini", "--", "convoy-host"]
