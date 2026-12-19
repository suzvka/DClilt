"""Build astrbot_plugin_dclilt.zip from adapters/astrbot plus the shared core."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from astrbot_plugin import OUT, build_zip


def main():
    out, count = build_zip(OUT)
    print(f'{out.name}: {count} files, {out.stat().st_size} bytes')


if __name__ == '__main__':
    main()
