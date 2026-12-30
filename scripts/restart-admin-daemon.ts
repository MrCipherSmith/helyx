#!/usr/bin/env bun
/**
 * Restart the host admin daemon, which also runs the supervisor.
 *
 * A full restart that leaves it alone leaves the supervisor on old code: on the
 * v1.60.0 update it had been running since 2 December.
 *
 * Under systemd this ends the unit's whole cgroup, possibly including the
 * caller, so it is always the last step of a restart. The tmux server normally
 * lives in its own scope; when it does not, restarting the unit would kill
 * every Claude session, and this refuses instead.
 */

import { resolve } from "path";

export const ADMIN_UNIT = "helyx-admin.service";

const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/** One shell script, so that the CLI, the daemon and `restart-host.ts` all run the same steps. */
export function adminDaemonRestartScript(opts: { botDir: string; bunBin: string }): string {
  const daemon = quote(resolve(opts.botDir, "scripts/admin-daemon.ts"));
  return `
unit=${ADMIN_UNIT}
case "$(systemctl --user is-active "$unit" 2>/dev/null)" in
  active|activating|reloading)
    server=$(tmux display-message -p '#{pid}' 2>/dev/null)
    if [ -n "$server" ] && grep -q "/$unit" "\${PROC_ROOT:-/proc}/$server/cgroup" 2>/dev/null; then
      echo "admin daemon NOT restarted: the tmux server runs inside $unit, and restarting it would kill every Claude session"
      exit 1
    fi
    systemctl --user restart --no-block "$unit" && echo "restarting $unit"
    exit
    ;;
esac
# Anchored, so an editor or a Claude session that merely names the file is not a match.
pids=$(pgrep -f '^([^ ]*/)?bun (run )?([^ ]*/)?scripts/admin-daemon\\.ts$')
for pid in $pids; do
  service=$(sed -n 's|.*/\\([^/]*\\.service\\)$|\\1|p' "\${PROC_ROOT:-/proc}/$pid/cgroup" 2>/dev/null | grep -v '^user@' | head -1)
  if [ -n "$service" ]; then
    echo "admin daemon NOT restarted: it is managed by $service, run: systemctl restart $service"
    exit 1
  fi
done
for pid in $pids; do kill "$pid" 2>/dev/null; done
for _ in $(seq 50); do
  alive=
  for pid in $pids; do kill -0 "$pid" 2>/dev/null && alive=1; done
  [ -z "$alive" ] && break
  sleep 0.2
done
if [ -n "$alive" ]; then
  echo "admin daemon NOT restarted: the old process did not stop"
  exit 1
fi
cd ${quote(opts.botDir)} || exit 1
nohup ${quote(opts.bunBin)} ${daemon} </dev/null >> /tmp/admin-daemon.log 2>&1 &
echo "admin daemon restarted (log: /tmp/admin-daemon.log)"
`;
}

if (import.meta.main) {
  const botDir = resolve(import.meta.dir, "..");
  const script = adminDaemonRestartScript({ botDir, bunBin: Bun.which("bun") ?? process.execPath });
  const proc = Bun.spawn(["bash", "-c", script], { stdout: "inherit", stderr: "inherit", stdin: "ignore" });
  process.exit(await proc.exited);
}
