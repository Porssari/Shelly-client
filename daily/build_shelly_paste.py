#!/usr/bin/env python3
"""Tuota Shelly-editoriin liitettävä versio: sama sisältö kuin rc, mutta ilman rivinsisennystä.

Gen2-skriptieditorin käytännön raja on noin 48–50 kt (merkkijonon pituus), ei pelkkä rivimäärä.
Sisennyksen poisto pienentää tiedostoa ~10 kt säilyttäen kommentit ja CONFIG-logit."""
import sys
from pathlib import Path


def main():
    if len(sys.argv) != 3:
        print("usage: build_shelly_paste.py <rc.js> <out-paste.js>", file=sys.stderr)
        sys.exit(2)
    inp, outp = Path(sys.argv[1]), Path(sys.argv[2])
    raw = inp.read_text(encoding="utf-8")
    out_lines = [ln.lstrip(" \t") for ln in raw.splitlines(keepends=False)]
    # yksi lopetusrivinvaihto
    out = "\n".join(out_lines) + "\n"
    outp.write_text(out, encoding="utf-8")
    print(len(raw.encode("utf-8")), "->", len(out.encode("utf-8")), "bytes", file=sys.stderr)


if __name__ == "__main__":
    main()
