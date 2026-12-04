#!/bin/sh
set -eu

runtime=$1
entry=$2
version_dir=${runtime%/*}
bun_root=${version_dir%/*}
case "$runtime" in
    */bun/*/magpie-bun)
        if [ -r "$bun_root/state.json" ]; then
            current=$(/usr/bin/plutil -extract current raw -o - "$bun_root/state.json" 2>/dev/null || true)
            if printf '%s\n' "$current" | /usr/bin/grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-+][a-zA-Z0-9.-]+)?$' &&
                [ -x "$bun_root/$current/magpie-bun" ]; then
                runtime=$bun_root/$current/magpie-bun
            fi
        fi
        ;;
esac
exec "$runtime" --no-env-file "$entry"
