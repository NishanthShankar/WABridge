#!/usr/bin/env python3
"""Delete copies of the bridge's data older than KEEP_DAYS days.

Copies are made by hand before a risky change (a migration, a deploy), as folders named
YYYYMMDD-HHMMSS[-what] in the backups folder. They hold everything the bridge keeps about
people, so they must not outlive the promise to erase someone within KEEP_DAYS days.

A folder is deleted when the date in its name is more than KEEP_DAYS days ago. Anything not
named that way (notes, scripts, other tools' folders) is left alone, and so is a plain file.

  prune-backups.py              delete what is too old
  prune-backups.py --dry-run    list what would be deleted, change nothing

Never prints what is in a copy: only folder names, dates and sizes.
"""
import argparse, datetime, os, pathlib, re, shutil, sys

BACKUP_DIR = pathlib.Path(os.environ.get("WABRIDGE_BACKUP_DIR", pathlib.Path.home() / "dev/WABridge-backups"))
KEEP_DAYS = int(os.environ.get("WABRIDGE_BACKUP_KEEP_DAYS", "7"))
DATED = re.compile(r"^(?P<date>\d{8})(-\d{6})?(-.+)?$")


def say(msg):
    print(f"{datetime.datetime.now().isoformat(timespec='seconds')} {msg}", flush=True)


def size_of(p: pathlib.Path) -> int:
    return sum(f.stat().st_size for f in p.rglob("*") if f.is_file() and not f.is_symlink())


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    if not BACKUP_DIR.is_dir():
        say(f"no backup folder {BACKUP_DIR}")
        return 0
    cutoff = datetime.date.today() - datetime.timedelta(days=KEEP_DAYS)
    for p in sorted(BACKUP_DIR.iterdir()):
        m = DATED.match(p.name)
        if not m or not p.is_dir() or p.is_symlink():
            continue
        try:
            made = datetime.datetime.strptime(m["date"], "%Y%m%d").date()
        except ValueError:
            continue
        if made >= cutoff:
            continue
        say(f"delete {p.name} (made {made}, {size_of(p) // 1024} KB)")
        if not args.dry_run:
            shutil.rmtree(p)
    return 0


if __name__ == "__main__":
    sys.exit(main())
