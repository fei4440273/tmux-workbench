FROM ubuntu:24.04
ARG APT_MIRROR=http://mirrors.aliyun.com/ubuntu
RUN set -eu; \
    printf 'Types: deb\nURIs: %s/\nSuites: noble noble-updates noble-security\nComponents: main\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n' \
      "$APT_MIRROR" > /etc/apt/sources.list.d/ubuntu.sources; \
    apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=12 -o APT::Update::Error-Mode=any update; \
    DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=12 install -y --no-install-recommends \
      bash ca-certificates coreutils curl file git less nano openssh-client procps python3 tmux tar gzip xz-utils; \
    ln -sf /usr/bin/python3 /usr/local/bin/python; \
    rm -rf /var/lib/apt/lists/*
ENV LANG=C.UTF-8 LC_ALL=C.UTF-8 TERM=xterm-256color
