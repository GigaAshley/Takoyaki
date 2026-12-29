#!/usr/bin/env bash
# try-app.sh — change and try an app on a throwaway copy, so the user's real
# data is never touched until the change works (§ Editing an existing app).
#
#   try-app.sh copy <slug>                   copy the app's code plus a
#                                            consistent snapshot of its data;
#                                            prints the copy's folder. Does
#                                            not start it.
#   try-app.sh run <slug> [NAME=value ...]   install, build and (re)start the
#                                            copy; prints its address
#   try-app.sh apply <slug>                  bring the copy's code (never its
#                                            data) into the real app, then
#                                            build and restart the real app
#   try-app.sh stop <slug>                   stop the copy and delete it
#
# Make code changes in the copy's folder, never the app's: building or
# running in the app's folder opens its real database (a build applies new
# migrations to it). `run` starts the copy the way the real app is started
# (same sandbox, same PATH), on port 20000+<app port>; NAME=value pairs go
# into its environment. Run it again to restart the copy.
#
# `apply` copies only code — src/, bin/, drizzle/, static/ and the top-level
# config files — and prints each file it changes. Anything else (uploaded
# files, data folders, databases) stays as it is in the real app.

set -euo pipefail

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
export PATH="$HOME/.bun/bin:$PATH"

log() { printf '[try-app] %s\n' "$*"; }
die() { printf '[try-app] ERROR: %s\n' "$*" >&2; exit 1; }

[ $# -ge 2 ] || die "usage: try-app.sh copy|run|apply|stop <slug> [NAME=value ...]"
CMD="$1"; SLUG="$2"; shift 2
[[ "$SLUG" =~ ^[a-z][a-z0-9-]*$ ]] || die "invalid slug: '$SLUG'"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNITS="$HERE/app-units.sh"
COPY_DIR="$HOME/.cache/try-app/$SLUG"
COPY_UNIT="try-$SLUG-copy"

# Top-level files `apply` carries over, besides src/, bin/, drizzle/ and static/.
CODE_FILES=(package.json bun.lock bun.lockb svelte.config.js vite.config.ts vite.config.js
            tsconfig.json server.js README.md drizzle.config.ts)

stop_copy() {
    systemctl --user stop "$COPY_UNIT" 2>/dev/null || true
    systemctl --user reset-failed "$COPY_UNIT" 2>/dev/null || true
}

port_free() { ! ss -ltn | grep -q ":$1 "; }

app_dir() { bash "$UNITS" find "$SLUG" 2>/dev/null || die "no app '$SLUG' on this box"; }
need_copy() { [ -d "$COPY_DIR" ] || die "no copy of '$SLUG' — run: try-app.sh copy $SLUG"; }

case "$CMD" in
copy)
    APP_DIR=$(app_dir)
    stop_copy
    rm -rf "$COPY_DIR"
    mkdir -p "$COPY_DIR"
    # Code and files, without dependencies or build output (rebuilt by `run`)
    # and without live database files (snapshotted below).
    tar -C "$APP_DIR" \
        --exclude=./node_modules --exclude=./build --exclude=./.svelte-kit \
        --exclude='*.sqlite' --exclude='*.sqlite3' --exclude='*.db' \
        --exclude='*.sqlite-wal' --exclude='*.sqlite-shm' --exclude='*.sqlite3-wal' \
        --exclude='*.sqlite3-shm' --exclude='*.db-wal' --exclude='*.db-shm' \
        --exclude=./.may-sleep -cf - . | tar -C "$COPY_DIR" -xf -
    # A plain copy of a live SQLite file can be torn; VACUUM INTO is consistent.
    snap=$(mktemp --suffix=.js)
    cat > "$snap" <<'JSEOF'
import { Database } from "bun:sqlite";
const [, , src, dst] = process.argv;
const d = new Database(src, { readonly: true });
d.exec(`VACUUM INTO '${dst.replace(/'/g, "''")}'`);
d.close();
JSEOF
    while IFS= read -r -d '' db; do
        rel="${db#"$APP_DIR"/}"
        mkdir -p "$COPY_DIR/$(dirname "$rel")"
        bun "$snap" "$db" "$COPY_DIR/$rel" || { rm -f "$snap"; die "couldn't snapshot $rel"; }
    done < <(find "$APP_DIR" -path "$APP_DIR/node_modules" -prune -o -type f \
                 \( -name '*.sqlite' -o -name '*.sqlite3' -o -name '*.db' \) -print0)
    rm -f "$snap"
    log "copy of $SLUG in $COPY_DIR — make your changes there, then: try-app.sh run $SLUG"
    ;;
run)
    APP_DIR=$(app_dir)
    need_copy
    APP_PORT=$(bash "$UNITS" port "$SLUG") || die "can't find the port of '$SLUG'"
    cport=$((20000 + APP_PORT))
    stop_copy
    port_free "$cport" || die "port $cport is already taken"
    (cd "$COPY_DIR" && bun install >/dev/null 2>&1 && bun run build >"$COPY_DIR/.try-build.log" 2>&1) \
        || die "the copy didn't build — see $COPY_DIR/.try-build.log"
    entry=./server.js; [ -f "$COPY_DIR/server.js" ] || entry=./build/index.js
    envs=(-E HOST=127.0.0.1 -E "PORT=$cport" -E NODE_ENV=production
          -E "PATH=$HOME/.bun/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin")
    for kv in "$@"; do
        [[ "$kv" == *=* ]] || die "expected NAME=value, got '$kv'"
        envs+=(-E "$kv")
    done
    # Same sandbox as the real app's unit (templates/units/app-SLUG.service.template).
    systemd-run --user --quiet --unit "$COPY_UNIT" -p WorkingDirectory="$COPY_DIR" \
        -p NoNewPrivileges=yes -p PrivateTmp=yes -p ProtectSystem=strict \
        -p ReadWritePaths="$COPY_DIR" -p "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX" \
        "${envs[@]}" "$HOME/.bun/bin/bun" "$entry" \
        || die "couldn't start the copy (systemd-run failed)"
    for _ in $(seq 1 60); do port_free "$cport" || break; sleep 0.25; done
    port_free "$cport" && die "the copy did not start (journalctl --user -u $COPY_UNIT)"
    log "copy of $SLUG running at http://127.0.0.1:$cport/ — try it in your desktop browser"
    ;;
apply)
    APP_DIR=$(app_dir)
    need_copy
    changed=$( {
        for d in src bin drizzle static; do
            [ -d "$COPY_DIR/$d" ] || continue
            mkdir -p "$APP_DIR/$d"
            # static/ can hold files an app adds at run time: add, never delete.
            del=--delete; [ "$d" = static ] && del=
            rsync -a $del --itemize-changes "$COPY_DIR/$d/" "$APP_DIR/$d/" | sed "s|^|$d/ |"
        done
        for f in "${CODE_FILES[@]}"; do
            [ -f "$COPY_DIR/$f" ] || continue
            cmp -s "$COPY_DIR/$f" "$APP_DIR/$f" 2>/dev/null && continue
            cp -p "$COPY_DIR/$f" "$APP_DIR/$f" && echo "updated $f"
        done
    } )
    [ -n "$changed" ] && printf '%s\n' "$changed" || log "no code differences to apply"
    (cd "$APP_DIR" && bun install >/dev/null 2>&1 && bun run build >/dev/null 2>&1) \
        || die "the real app didn't build — run bun run build in $APP_DIR to see why"
    systemctl --user restart "app-$SLUG" || die "couldn't restart app-$SLUG"
    log "applied and restarted $SLUG; look at it (look only), then: try-app.sh stop $SLUG"
    ;;
stop)
    stop_copy
    rm -rf "$COPY_DIR"
    log "stopped; copy removed"
    ;;
*)
    die "unknown command '$CMD' (copy, run, apply or stop)"
    ;;
esac
