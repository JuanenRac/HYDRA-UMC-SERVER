#!/usr/bin/env python3
# Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
# GPL-3.0-or-later - see LICENSE
"""check_password_eye.py - every password/token/key field needs a show/hide (eye) control.

Usage:
  py -3 -I check_password_eye.py [--repo DIR] [--list] [--allow FILE]

Exit 0 when every password field found has a reveal toggle nearby (or is
allowed); exit 1 otherwise. `--list` prints every field (also those with an
eye) as `repo|file|line|kind|eye` and always exits 0.

A field is detected by pattern (html/js/ts/tsx, Kotlin Compose and XML views,
SwiftUI SecureField, QML echoMode, Qt/PySide EchoMode, tkinter show="*").
It "has an eye" when a toggle marker appears within +-WINDOW lines.
Exceptions: a line `password-eye: allow (reason)` anywhere in the window, or
a line `path-glob  # reason` in `.password-eye-allow` at the repo root.
This file is identical in every repo; do not fork it.
"""
from __future__ import annotations

import argparse
import fnmatch
import os
import re
import sys

WINDOW = 30
SKIP_DIRS = {
    ".git", "node_modules", "build", "dist", "target", ".gradle", "managed_components",
    "__pycache__", ".venv", "venv", "vendor", "coverage", ".idea", "Pods", "DerivedData",
    "out", ".next", "playwright-report", "test-results",
}
EXTS = {
    ".html", ".htm", ".js", ".mjs", ".jsx", ".ts", ".tsx", ".vue", ".svelte",
    ".kt", ".java", ".xml", ".swift", ".qml", ".py", ".cpp", ".h", ".hpp", ".rs", ".dart",
}
SKIP_NAME = re.compile(r"(\.min\.|\.bundle\.|\.d\.ts$|package-lock|_pb2|\.generated\.)")
TEST_PATH = re.compile(r"(^|/)(tests?|__tests__|spec|fixtures|e2e|docs?)/|\.(test|spec)\.")

# (kind, field regex, eye regex)
RULES = [
    ("html-password",
     re.compile(r"""type\s*[=:]\s*\{?\s*["']password["']""", re.I),
     re.compile(r"""\.type\s*=(?!=)|setAttribute\(\s*["']type["']|showPass|show-pass|toggle[-_ ]?(pass|secret|token|vis|reveal)|"""
                r"""reveal|pw-?eye|password-eye|eyeRow|pwEye|PasswordInput|passwordField|\beye(-?off|-?toggle)?\b|\bEye(Off)?\b|visibility|showSecret|showToken|\bshow\b.*\bhide\b|aria-pressed""", re.I)),
    ("compose-password",
     re.compile(r"PasswordVisualTransformation\(\)"),
     re.compile(r"VisualTransformation\.None|Visibility(Off)?\b|showPassword|passwordVisible|\brevealed\b", re.I)),
    ("android-view-password",
     re.compile(r"""inputType\s*=\s*["'][^"']*[pP]assword|passwordToggle|endIconMode\s*=\s*["']password_toggle"""),
     re.compile(r"""password_toggle|passwordToggleEnabled""")),
    ("swiftui-secure",
     re.compile(r"\bSecureField\s*\("),
     re.compile(r"eye(\.slash)?\"|showPassword|isSecure|revealed|\breveal\b", re.I)),
    ("qml-echomode",
     re.compile(r"echoMode\s*:\s*(TextInput\.)?(Password|PasswordEchoOnEdit)\b|echoMode\s*:[^\n]*TextInput\.Password"),
     re.compile(r"TextInput\.Normal|\brevealed\b|showPassword|eye|reveal", re.I)),
    ("qt-echomode",
     re.compile(r"QLineEdit\.(EchoMode\.)?Password|EchoMode\.Password"),
     re.compile(r"EchoMode\.Normal|QLineEdit\.Normal|setEchoMode\(", re.I)),
    ("tk-show",
     re.compile(r"""show\s*=\s*["']\*["']"""),
     re.compile(r"""show\s*=\s*["']{2}|\[\s*["']show["']\s*\]""")),
    ("flutter-obscure",
     re.compile(r"obscureText\s*:\s*(?!false)"),
     re.compile(r"_show\w*|_visible|_reveal\w*|Icons\.visibility|visibility_?off|_obscure", re.I)),
    ("cli-getpass",
     re.compile(r"\bgetpass\.getpass\("),
     re.compile(r"NEVER_MATCH_CLI")),
]
PREFILTER = re.compile(r"assword|echoMode|EchoMode|show\s*=|SecureField|getpass|obscureText")
WINDOWS = {"html-password": 16, "compose-password": 8, "swiftui-secure": 8, "qml-echomode": 12, "qt-echomode": 12, "tk-show": 8, "flutter-obscure": 7}
OWN_EYE = re.compile(r"eyeRow\(|PasswordInput|passwordField\(|withEye\(|pwEye\(|[-_]eye[\"' >]")
ALLOW_INLINE = re.compile(r"password-eye:\s*allow", re.I)


def load_allow(root: str) -> list[str]:
    path = os.path.join(root, ".password-eye-allow")
    out: list[str] = []
    if os.path.isfile(path):
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                line = line.split("#", 1)[0].strip()
                if line:
                    out.append(line)
    return out


def scan(root: str, include_tests: bool = False):
    root = os.path.abspath(root)
    allow = load_allow(root)
    me = os.path.abspath(__file__)
    for dp, dns, fns in os.walk(root):
        dns[:] = [d for d in dns if d not in SKIP_DIRS]
        for fn in fns:
            ext = os.path.splitext(fn)[1].lower()
            full = os.path.join(dp, fn)
            if ext not in EXTS or SKIP_NAME.search(fn) or os.path.abspath(full) == me:
                continue
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            if not include_tests and TEST_PATH.search(rel):
                continue
            try:
                with open(full, encoding="utf-8", errors="replace") as fh:
                    lines = fh.read().splitlines()
            except OSError:
                continue
            if not any(PREFILTER.search(ln) for ln in lines):
                continue
            for kind, field, eye in RULES:
                win_n = WINDOWS.get(kind, WINDOW)
                for i, line in enumerate(lines):
                    if not field.search(line):
                        continue
                    ls = line.lstrip()
                    if ls.startswith(("import ", "//", "#", "*", "/*")) and kind != "tk-show":
                        continue
                    if kind == "html-password" and not re.search(r"<input|input|Input|\.type\s*=", line):
                        # JSX may put the attribute on its own line: look back for the tag it belongs to
                        if not (re.search(r"type\s*=", line) and any(re.search(r"<input|<Input", lines[k]) for k in range(max(0, i - 8), i))):
                            continue  # option object of a helper, not a field
                    if kind == "compose-password" and "KeyboardType.Password" in line and any(
                            "PasswordVisualTransformation(" in lines[k]
                            for k in range(max(0, i - 8), min(len(lines), i + 9))):
                        continue  # counted once, at the transformation
                    lo, hi = max(0, i - win_n), min(len(lines), i + win_n + 1)
                    win = lines[lo:hi]
                    if kind == "html-password" and "<" not in line and "type" not in line.lower():
                        continue
                    # a rule that only declares the type of a field in a type map is not a field
                    if kind == "html-password" and re.search(r"""["']password["']\s*[,)]?\s*(===|!==|==|!=)|(===|!==|==|!=)\s*["']password["']""", line):
                        continue
                    # the field line counts as its own eye only for patterns that carry the
                    # toggle on the same line (ternary echoMode, Compose conditional)
                    has_eye = any(eye.search(w) for j, w in enumerate(win) if lo + j != i)
                    if kind in ("compose-password", "qml-echomode", "android-view-password", "flutter-obscure"):
                        has_eye = has_eye or eye.search(line) is not None
                    if kind == "html-password" and OWN_EYE.search(line):
                        has_eye = True  # the helper that adds the eye wraps the field on this very line
                    allowed = kind == "cli-getpass" or any(ALLOW_INLINE.search(w) for w in win) or any(
                        fnmatch.fnmatch(rel, g) for g in allow)
                    yield rel, i + 1, kind, has_eye, allowed


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default=".")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--tests", action="store_true", help="also scan test/doc folders")
    a = ap.parse_args()
    name = os.path.basename(os.path.abspath(a.repo))
    bad = 0
    total = 0
    for rel, ln, kind, eye, allowed in scan(a.repo, a.tests):
        total += 1
        state = "eye" if eye else ("allowed" if allowed else "MISSING")
        if a.list:
            print(f"{name}|{rel}|{ln}|{kind}|{state}")
        if not eye and not allowed:
            bad += 1
            if not a.list:
                print(f"PASSWORD_EYE=MISSING {rel}:{ln} ({kind})")
    if a.list:
        return 0
    if bad:
        print(f"PASSWORD_EYE=FAIL {bad} of {total} password field(s) without a show/hide control; "
              "add the eye or document an exception (.password-eye-allow or 'password-eye: allow (reason)')")
        return 1
    print(f"PASSWORD_EYE=PASS ({total} field(s) checked)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
