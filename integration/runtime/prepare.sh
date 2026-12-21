#!/usr/bin/env bash
# Copy only the required programs from the full release, never host state or credentials.
set -euo pipefail
cd -P -- "$(dirname -- "$0")/../.."
dest=${1:?Pass a new absolute runtime directory under a private parent}
[[ "$dest" == /* && ! -e "$dest" && ! -L "$dest" && -x host-v1/bin/herdr ]]
umask 077
mkdir "$dest"
mkdir -p "$dest"/{integration/runtime,webapp}
cp -a integration/runtime/gpu-check.py "$dest/integration/runtime/"
cp -a bin config host-v1 runtime "$dest/"
cp -a webapp/vendor webapp/{server,accounts,workspaces,aris_layout,file_ops,research_lab}.py "$dest/webapp/"
cp -a integration/{host-wizard.py,tmux-web.conf} "$dest/integration/"
chmod -R a+rX "$dest"
