#!/usr/bin/env bash
# cargo's rustc-wrapper, from the image's $CARGO_HOME/config.toml: rustc
# through sccache, on the automatic caches' loopback server (auto-cache.mjs
# serve), while that serves; else rustc itself. sccache fails a build whose
# storage it can't reach when its server starts, so the check is the
# server's pid. Its sccache server has a port of its own, so a job's own
# sccache never talks to it. A job's own RUSTC_WRAPPER, CARGO_BUILD_RUSTC_WRAPPER or
# project config takes precedence over this one; one that sets any SCCACHE_
# variable, BACKMESH_AUTO_CACHE=false or BACKMESH_AUTO_CACHE_SCCACHE=false
# gets rustc itself.
state=${BACKMESH_AUTO_STATE:-}
if [[ -z ${!SCCACHE_*} && ${BACKMESH_AUTO_CACHE:-} != false && ${BACKMESH_AUTO_CACHE_SCCACHE:-} != false && -n $state ]] \
  && read -r pid 2>/dev/null <"$state/serving" && kill -0 "$pid" 2>/dev/null; then
  SCCACHE_WEBDAV_ENDPOINT=http://127.0.0.1:4230 SCCACHE_SERVER_PORT=4229 SCCACHE_IDLE_TIMEOUT=0 exec /usr/local/libexec/backmesh/sccache "$@"
fi
exec "$@"
