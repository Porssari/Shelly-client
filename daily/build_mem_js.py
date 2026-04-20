#!/usr/bin/env python3
"""Tiivistä Shelly-skripti: kommentit pois + (CONFIG.logLevel...) && console.log(...) -lauseet pois."""
import re
import sys


def strip_js_comments(text: str) -> str:
    out = []
    i, n = 0, len(text)
    in_squote = in_dquote = in_bt = False
    in_line_comment = in_block_comment = False
    escape = False
    while i < n:
        c = text[i]
        if in_line_comment:
            if c == "\n":
                in_line_comment = False
                out.append(c)
            i += 1
            continue
        if in_block_comment:
            if c == "*" and i + 1 < n and text[i + 1] == "/":
                in_block_comment = False
                i += 2
            else:
                i += 1
            continue
        if escape:
            out.append(c)
            escape = False
            i += 1
            continue
        if in_dquote:
            out.append(c)
            if c == "\\":
                escape = True
            elif c == '"':
                in_dquote = False
            i += 1
            continue
        if in_squote:
            out.append(c)
            if c == "\\":
                escape = True
            elif c == "'":
                in_squote = False
            i += 1
            continue
        if in_bt:
            out.append(c)
            if c == "\\":
                escape = True
            elif c == "`":
                in_bt = False
            i += 1
            continue
        if c == "/" and i + 1 < n:
            if text[i + 1] == "/":
                in_line_comment = True
                i += 2
                continue
            if text[i + 1] == "*":
                in_block_comment = True
                i += 2
                continue
        if c == '"':
            in_dquote = True
            out.append(c)
            i += 1
            continue
        if c == "'":
            in_squote = True
            out.append(c)
            i += 1
            continue
        if c == "`":
            in_bt = True
            out.append(c)
            i += 1
            continue
        out.append(c)
        i += 1
    return "".join(out)


def find_balanced(text: str, open_pos: int) -> int:
    """open_pos osoittaa '('. Palauttaa indeksin heti ')'-merkin jälkeen."""
    depth = 0
    k = open_pos
    in_squote = in_dquote = in_bt = False
    escape = False
    while k < len(text):
        c = text[k]
        if escape:
            escape = False
            k += 1
            continue
        if in_dquote:
            if c == "\\":
                escape = True
            elif c == '"':
                in_dquote = False
            k += 1
            continue
        if in_squote:
            if c == "\\":
                escape = True
            elif c == "'":
                in_squote = False
            k += 1
            continue
        if in_bt:
            if c == "\\":
                escape = True
            elif c == "`":
                in_bt = False
            k += 1
            continue
        if c == '"':
            in_dquote = True
            k += 1
            continue
        if c == "'":
            in_squote = True
            k += 1
            continue
        if c == "`":
            in_bt = True
            k += 1
            continue
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return k + 1
        k += 1
    return -1


def remove_config_console_logs(text: str) -> str:
    key = "(CONFIG.logLevel <= LOG."
    out = []
    i = 0
    while i < len(text):
        j = text.find(key, i)
        if j == -1:
            out.append(text[i:])
            break
        out.append(text[i:j])
        cidx = text.find("console.log(", j)
        if cidx == -1 or cidx - j > 400:
            out.append(text[j : j + len(key)])
            i = j + len(key)
            continue
        mid = text[j:cidx]
        if "&&" not in mid:
            out.append(text[j:cidx])
            i = cidx
            continue
        lp = cidx + len("console.log(") - 1
        end = find_balanced(text, lp)
        if end == -1:
            out.append(text[j:end])
            break
        k = end
        while k < len(text) and text[k] in " \t\r\n":
            k += 1
        if k < len(text) and text[k] == ";":
            k += 1
        elif k < len(text) and text[k] == ",":
            k += 1
        i = k
    return "".join(out)


def remove_message_log_line(text: str) -> str:
    """Poista stopSelfScript-tyyppi: message && (CONFIG.logLevel ... console.log(message);"""
    return re.sub(
        r"\s*message\s*&&\s*\(CONFIG\.logLevel <= LOG\.\w+\)\s*&&\s*console\.log\(message\);\s*\n",
        "\n",
        text,
    )


def fix_dangling_and(text: str) -> str:
    """Korjaa poiston jälkeen jääneet 'message &&' ja '!x &&' ilman oikeaa puolta."""
    text = re.sub(r"\bmessage &&\s*\n\s*", "", text)
    text = re.sub(r"!scriptStorageEnabled &&\s*\n\s*", "", text)
    return text


def remove_log_catch_strings(text: str) -> str:
    """Yhden parametrin logCatch(e), ei merkkijono-lähdettä."""
    return re.sub(
        r"function logCatch\(where, e\) \{[^}]*\}",
        "function logCatch(e){}",
        text,
        count=1,
    )


def strip_logcatch_place_labels(text: str) -> str:
    return re.sub(r'logCatch\("[^"]*"\s*,\s*', "logCatch(", text)


def collapse_ws(text: str) -> str:
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text


def strip_stop_self_script_args(text: str) -> str:
    """Lyhyet stopSelfScript()-kutsut (ei pitkiä merkkijonoja lähdekoodissa)."""
    return re.sub(r'stopSelfScript\("[^"]*"\)', "stopSelfScript()", text)


def shorten_version_line(text: str) -> str:
    return re.sub(r'let VERSION = "Shelly-[^"]+"', 'let VERSION="3.1.0-m"', text, count=1)


def strip_stop_self_script_param(text: str) -> str:
    return re.sub(r"function stopSelfScript\(message\)", "function stopSelfScript()", text, count=1)


def main():
    inp, outp = sys.argv[1], sys.argv[2]
    with open(inp, "r", encoding="utf-8") as f:
        raw = f.read()
    n0 = len(raw)
    s = strip_js_comments(raw)
    s = remove_config_console_logs(s)
    s = remove_message_log_line(s)
    s = fix_dangling_and(s)
    s = remove_log_catch_strings(s)
    s = strip_logcatch_place_labels(s)
    s = re.sub(r"let LOG = \{[^}]+\};\s*\n", "", s, count=1)
    s = re.sub(r",\s*\n\s*logLevel:\s*\d+", "", s, count=1)
    s = strip_stop_self_script_args(s)
    s = shorten_version_line(s)
    s = strip_stop_self_script_param(s)
    s = collapse_ws(s)
    with open(outp, "w", encoding="utf-8") as f:
        f.write(s)
    print(n0, "->", len(s), file=sys.stderr)


if __name__ == "__main__":
    main()
