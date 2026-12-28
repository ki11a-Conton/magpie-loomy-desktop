"""Solve a GeeTest V4 challenge for Loomy check-in with PyPasser (pure HTTP).

Usage: python geetest_v4_solve.py <captcha_id> [lang]
Prints a single JSON object to stdout:
  {"ok": true, "lot_number": ..., "captcha_output": ..., "pass_token": ..., "gen_time": ...}
  {"ok": false, "error": ...}
"""

import json
import os
import sys


def _emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False))
    sys.stdout.flush()


def main():
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        _emit({"ok": False, "error": "missing captcha_id"})
        return 2

    captcha_id = sys.argv[1].strip()
    lang = sys.argv[2].strip() if len(sys.argv) > 2 and sys.argv[2].strip() else "zho"

    here = os.path.dirname(os.path.abspath(__file__))
    vendor = os.path.join(os.path.dirname(here), "vendor")
    if os.path.isdir(vendor) and vendor not in sys.path:
        sys.path.insert(0, vendor)

    try:
        from pypasser.captcha import geetest
    except Exception as exc:
        _emit({"ok": False, "error": "pypasser import failed: %s: %s" % (type(exc).__name__, exc)})
        return 3

    try:
        result = geetest.v4.solve(
            captcha_id=captcha_id,
            risk_type="auto",
            lang=lang,
            attempts=3,
            timeout=20,
        )
        seccode = json.loads(result.response_token)
        if not result.is_solved:
            _emit({"ok": False, "error": "geetest solver reported not solved"})
            return 4
        _emit({
            "ok": True,
            "lot_number": str(seccode["lot_number"]),
            "captcha_output": str(seccode["captcha_output"]),
            "pass_token": str(seccode["pass_token"]),
            "gen_time": str(seccode["gen_time"]),
        })
        return 0
    except Exception as exc:
        _emit({"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)})
        return 4


if __name__ == "__main__":
    sys.exit(main())
