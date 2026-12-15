#!/bin/sh
# Supply the original TaskAuth archive, its extracted source root, or install taskauth-pdp.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
if [ "$#" -gt 0 ] && [ "${1#-}" = "$1" ]; then
    case "$1" in
        *.zip)
            if [ ! -f "$1" ]; then echo "TaskAuth ZIP not found: $1" >&2; exit 1; fi
            source_dir="$1/openclaw_task_authorization-main/pdp" ;;
        *)
            source_dir="$1/pdp"
            if [ ! -f "$source_dir/taskauth/server.py" ]; then
                echo "Expected a TaskAuth checkout containing pdp/taskauth/server.py" >&2
                exit 1
            fi ;;
    esac
    export PYTHONPATH="$source_dir"
    shift
fi
exec "${PYTHON:-python3}" -B "$here/serve.py" "$@"
