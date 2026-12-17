#!/usr/bin/env python3
"""Rotate the bridge's logs so no line in them is older than KEEP_DAYS days.

Run once a day (launchd: com.openwa.log-rotate). For each log that has anything in it:
copy it to <name>.<YYYYMMDD-HHMMSS> and empty it in place. The writers (launchd's
StandardOutPath/StandardErrorPath) keep their file open in append mode, so an emptied file
simply grows again from the start. Then every rotated copy last written more than
KEEP_DAYS - 1 days ago is deleted: a copy holds at most one day of lines, so nothing kept is
older than KEEP_DAYS days.

  rotate-logs.py              rotate and prune
  rotate-logs.py --dry-run    say what would happen, change nothing

Never prints what is in a log: only names, sizes and dates.
"""
import argparse, datetime, os, pathlib, re, shutil, sys, time

LOG_DIR = pathlib.Path(os.environ.get("WABRIDGE_LOG_DIR", pathlib.Path.home() / "dev/WABridge/logs"))
KEEP_DAYS = int(os.environ.get("WABRIDGE_LOG_KEEP_DAYS", "7"))
# The server's and the tunnel's output
LOGS = ["stdout.log", "stderr.log", "tunnel-stderr.log", "tunnel-stdout.log", "key-alert.err.log"]
ROTATED = re.compile(r"^(?P<base>.+\.log)\.\d{8}-\d{6}$")


def say(msg):
    print(f"{datetime.datetime.now().isoformat(timespec='seconds')} {msg}", flush=True)


def rotate(path: pathlib.Path, stamp: str, dry: bool) -> None:
    size = path.stat().st_size
    if size == 0:
        return
    dest = path.with_name(f"{path.name}.{stamp}")
    say(f"rotate {path.name} ({size} bytes) -> {dest.name}")
    if dry:
        return
    shutil.copy2(path, dest)
    # Empty it in place: the writer's descriptor stays valid
    with open(path, "r+b") as f:
        f.truncate(0)
    os.chmod(dest, 0o600)


def prune(dir: pathlib.Path, now: float, dry: bool) -> None:
    limit = now - (KEEP_DAYS - 1) * 86400
    for p in sorted(dir.iterdir()):
        if not ROTATED.match(p.name) or not p.is_file():
            continue
        if p.stat().st_mtime < limit:
            say(f"delete {p.name} (last written {datetime.datetime.fromtimestamp(p.stat().st_mtime):%Y-%m-%d %H:%M})")
            if not dry:
                p.unlink()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    if not LOG_DIR.is_dir():
        say(f"no log folder {LOG_DIR}")
        return 1
    now = time.time()
    stamp = datetime.datetime.fromtimestamp(now).strftime("%Y%m%d-%H%M%S")
    for name in LOGS:
        p = LOG_DIR / name
        if p.is_file():
            rotate(p, stamp, args.dry_run)
    prune(LOG_DIR, now, args.dry_run)
    return 0


if __name__ == "__main__":
    sys.exit(main())
