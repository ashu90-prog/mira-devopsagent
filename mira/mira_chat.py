#!/usr/bin/env python3
"""Mira's chat window. Tiny on purpose: it only talks to the running agent over 127.0.0.1:7777,
so it loads no web/AI code and closing it never stops Mira.

  mira            open the chat
  mira ask ...    one question, one answer (for scripts)
"""
import json, os, socket, sys, textwrap, shutil, threading, time

try:
    import readline  # arrow keys + history, if available
except ImportError:
    readline = None

PORT = 7777
PINK, ROSE, DIM, BOLD, RESET = "\033[38;5;218m", "\033[38;5;211m", "\033[2m", "\033[1m", "\033[0m"
if os.environ.get("NO_COLOR"):
    PINK = ROSE = DIM = BOLD = RESET = ""

FACES = {                      # small, plain characters so every terminal shows them
    "happy":    "( ^ ‿ ^ )",
    "worried":  "( o _ O )",
    "sorry":    "( ; _ ; )",
    "thinking": "( o . o )",
}
SHORT = {"happy": "^‿^", "worried": "o_O", "sorry": ";_;", "thinking": "o.o"}

COMMANDS = [
    ("/status", "how everything is doing"),
    ("/link", "the website's public address"),
    ("/visits", "who's been visiting"),
    ("/analytics", "analytics dashboard link + login"),
    ("/alerts", "recent warnings"),
    ("/restart web|tunnel", "restart a service"),
    ("/logs web|tunnel", "last lines of a log"),
    ("/space", "the Hugging Face Space"),
    ("/disk", "free space on the phone"),
    ("/deploy", "pull the latest site from git"),
    ("/files [folder]", "browse F:\\Startup on the drive"),
    ("/find <name>", "search file names in F:\\Startup"),
    ("/read <file>", "show a file from F:\\Startup"),
    ("/note <text>", "save a note into 99-Inbox"),
    ("/remember <type>: <fact>", "save to my memory (owner/startup/decision/plan/note)"),
    ("/forget <words>", "remove a memory"),
    ("/memories", "what I remember"),
    ("/see <image>", "look at an image (Vision)"),
    ("/hear <audio>", "listen to audio (Audio)"),
    ("/clear", "forget this chat, clean screen"),
    ("/face", "show my face + status again"),
    ("/exit", "leave (I keep running)"),
]
ALIASES = {"/link": "url", "/url": "url", "/analytics": "analytics", "/status": "status", "/visits": "visits", "/alerts": "alerts",
           "/space": "space", "/disk": "disk", "/deploy": "deploy"}


def width():
    return max(40, min(100, shutil.get_terminal_size((80, 24)).columns))


def connect():
    s = socket.create_connection(("127.0.0.1", PORT), timeout=5)
    s.settimeout(900)   # long answers + web/file look-ups can take minutes
    return s, s.makefile("rw", encoding="utf-8")


def ask(f, text):
    f.write(json.dumps({"msg": text}) + "\n")
    f.flush()
    line = f.readline()
    if not line:
        raise ConnectionError
    d = json.loads(line)
    return d.get("reply", ""), d.get("mood", "happy")


def banner(f):
    try:
        status, mood = ask(f, "__hello__")
    except (OSError, ConnectionError, ValueError):
        status, mood = "status unknown", "sorry"
    face = FACES.get(mood, FACES["happy"])
    print(f"""
{PINK}      ✿
   .-------.
  {face}{RESET}   {BOLD}Mira{RESET} {DIM}· caretaker of the Oppo server{RESET}
{PINK}   '-------'{RESET}  {DIM}{status}{RESET}
""")
    print(f"{DIM}  talk normally, or try: /status  /visits  /link  /help   ·   /exit leaves (I keep running){RESET}\n")


def show_help():
    print(f"\n{BOLD}  Commands{RESET}")
    for c, what in COMMANDS:
        print(f"  {ROSE}{c:<22}{RESET}{DIM}{what}{RESET}")
    print(f"{DIM}  …or just ask in plain words: \"is the site ok?\", \"how many visitors today?\"{RESET}\n")


import re
ANSI = re.compile(r"\033\[[0-9;]*m")


def style(line):
    """Light markdown: **bold**, `code`, headings, bullets."""
    line = re.sub(r"\*\*(.+?)\*\*", lambda m: f"{BOLD}{m.group(1)}{RESET}", line)
    line = re.sub(r"`([^`]+)`", lambda m: f"{ROSE}{m.group(1)}{RESET}", line)
    return line


# ---- Markdown -> neat box lines -------------------------------------------------------------------
# Inline markup is turned into (character, style) pairs BEFORE wrapping, so ** and ` never count toward
# the width and bold/code that wraps onto the next line keeps its colour. Lists keep a hanging indent,
# numbered steps keep their follow-on lines under the text, ``` blocks are shown as-is, tables are lined up.
STYLES = {None: "", "b": BOLD, "c": ROSE, "h": BOLD + ROSE, "d": DIM}
INLINE = re.compile(r"`([^`]+)`|\*\*(.+?)\*\*|__(.+?)__|\[([^\]]+)\]\((\S+?)\)")
LIST = re.compile(r"^(\s*)([-*+•]|\d+[.)])\s+(.*)$")
RULE = re.compile(r"^\s*(-{3,}|\*{3,}|_{3,})\s*$")


def inline(text, base=None):
    """'Run **this** `cmd`' -> [(ch, style), ...] with the markers removed."""
    out, pos = [], 0
    for m in INLINE.finditer(text):
        out += [(c, base) for c in text[pos:m.start()]]
        if m.group(1) is not None:
            out += [(c, "c") for c in m.group(1)]
        elif m.group(2) is not None or m.group(3) is not None:
            out += inline(m.group(2) or m.group(3), "b")
        else:                                   # [text](url) -> text (url)
            out += [(c, base) for c in m.group(4)] + [(c, "c") for c in f" ({m.group(5)})"]
        pos = m.end()
    out += [(c, base) for c in text[pos:]]
    return out


def paint(chars):
    s, cur = "", None
    for c, st in chars:
        if st != cur:
            s += RESET if cur else ""
            s += STYLES.get(st, "")
            cur = st
        s += c
    return s + (RESET if cur else "")


def wrap(chars, width, first="", rest=None, prefix_style=None):
    """Greedy word wrap of styled chars; returns painted lines. Long words (URLs) are cut."""
    rest = first if rest is None else rest
    words, w = [], []
    for ch in chars:
        if ch[0] in " \t":
            if w:
                words.append(w); w = []
        else:
            w.append(ch)
    if w:
        words.append(w)
    lines, line, pre = [], [], first
    for word in words:
        room = max(10, width - len(pre))
        while len(word) > room and not line:   # a single word wider than the line
            lines.append(paint([(c, prefix_style) for c in pre]) + paint(word[:room]))
            word, pre = word[room:], rest
            room = max(10, width - len(pre))
        if line and len(line) + 1 + len(word) > room:
            lines.append(paint([(c, prefix_style) for c in pre]) + paint(line))
            line, pre = [], rest
            room = max(10, width - len(pre))
            while len(word) > room:
                lines.append(paint([(c, prefix_style) for c in pre]) + paint(word[:room]))
                word = word[room:]
        line = line + [(" ", None)] + word if line else list(word)
    if line or not lines:
        lines.append(paint([(c, prefix_style) for c in pre]) + paint(line))
    return lines


def table(rows, inner):
    cells = [[c.strip() for c in r.strip().strip("|").split("|")] for r in rows
             if not re.fullmatch(r"[\s|:\-]+", r)]
    if not cells:
        return []
    n = max(len(r) for r in cells)
    cells = [r + [""] * (n - len(r)) for r in cells]
    plain = [["".join(c for c, _ in inline(x)) for x in r] for r in cells]
    widths = [max(len(r[i]) for r in plain) for i in range(n)]
    if sum(widths) + 3 * (n - 1) <= inner:     # fits: line the columns up
        out = []
        for k, r in enumerate(cells):
            parts = [paint(inline(x, "b" if k == 0 else None)) + " " * (widths[i] - len(plain[k][i]))
                     for i, x in enumerate(r)]
            out.append(f" {DIM}│{RESET} ".join(parts))
            if k == 0 and len(cells) > 1:
                out.append(DIM + "─┼─".join("─" * w for w in widths) + RESET)
        return out
    out, head = [], cells[0]                    # too wide: one bullet per row, "Header: value"
    for r in cells[1:] or cells:
        chars = []
        for i, x in enumerate(r):
            if not x:
                continue
            if chars:
                chars += [(c, "d") for c in " · "]
            if len(cells) > 1 and head[i]:
                chars += [(c, "b") for c in "".join(ch for ch, _ in inline(head[i])) + ": "]
            chars += inline(x)
        out += wrap(chars, inner, "• ", "  ")
    return out


def box_lines(reply, inner):
    """Turn the reply's Markdown into lines that fit inside the box."""
    out = []
    lines = reply.strip().replace("\r", "").split("\n")
    i, hang = 0, None           # hang: indent of the list item that indented follow-on lines belong to

    def blank():
        if out and out[-1] != "":
            out.append("")

    while i < len(lines):
        raw = lines[i].rstrip().rstrip("\\").rstrip()
        s = raw.strip()
        if s.startswith("```"):                 # code block: verbatim, coloured, hard-wrapped
            i += 1
            block = []
            while i < len(lines) and not lines[i].strip().startswith("```"):
                block.append(lines[i].rstrip().replace("\t", "    "))
                i += 1
            i += 1
            pad = (hang or "") + "  "
            for b in block or [""]:
                b = b or " "
                for k in range(0, len(b), max(1, inner - len(pad))):
                    out.append(pad + ROSE + b[k:k + inner - len(pad)] + RESET)
            continue
        if not s:
            blank()
            i += 1
            continue
        if s.startswith("|"):                   # table
            rows = []
            while i < len(lines) and lines[i].strip().startswith("|"):
                rows.append(lines[i]); i += 1
            blank(); out += table(rows, inner); blank()
            hang = None
            continue
        i += 1
        h = re.match(r"^#{1,6}\s+(.*)$", s)
        if h:
            blank()
            out += wrap(inline(h.group(1).strip("# "), "h"), inner)
            hang = None
            continue
        if RULE.match(s):
            blank(); out.append(DIM + "─" * inner + RESET); blank()
            continue
        if s.startswith(">"):
            out += wrap(inline(s.lstrip("> ").strip(), "d"), inner, "│ ", "│ ", "d")
            continue
        m = LIST.match(raw)
        if m:
            level = min(len(m.group(1).replace("\t", "    ")) // 2, 3)
            mark = "•" if m.group(2) in "-*+•" else m.group(2)
            first = "  " * level + mark + " "
            hang = " " * len(first)
            out += wrap(inline(m.group(3)), inner, first, hang)
            continue
        indented = raw[:1] in (" ", "\t")
        if hang is not None and (indented or (out and out[-1] != "")):
            out += wrap(inline(s), inner, hang)   # follow-on text of the list item above
            continue
        hang = None
        out += wrap(inline(s), inner)
    while out and out[-1] == "":
        out.pop()
    return out or [""]


def thinking(done):
    """'( o . o ) thinking... 12s' while Mira works, so a long answer doesn't look like a hang."""
    t, dots = time.time(), 0
    while not done.wait(0.5):
        dots = dots % 3 + 1
        print(f"{DIM}{FACES['thinking']} thinking{'.' * dots:<3} {int(time.time() - t)}s{RESET}   ",
              end="\r", flush=True)


def say(reply, mood):
    w = min(width() - 2, 88)
    inner = w - 4
    face = SHORT.get(mood, "^‿^")
    title = f" ✿ mira · {face} "
    print(f"{PINK}╭─{RESET}{ROSE}{title}{RESET}{PINK}{'─' * max(0, w - len(title) - 3)}╮{RESET}")
    for line in box_lines(reply, inner):
        visible = len(ANSI.sub("", line))
        print(f"{PINK}│{RESET} {line}{' ' * max(0, inner - visible)} {PINK}│{RESET}")
    print(f"{PINK}╰{'─' * (w - 2)}╯{RESET}\n")


def translate(text):
    """Turn /commands into what the agent understands."""
    if not text.startswith("/"):
        return text
    head, _, rest = text.partition(" ")
    head = head.lower()
    if head in ALIASES:
        return ALIASES[head]
    if head in ("/restart", "/logs"):
        return f"{head[1:]} {rest.strip()}"
    if head in ("/files", "/find", "/read", "/note", "/remember", "/forget"):
        return f"!{head[1:]} {rest.strip()}"
    if head == "/memories":
        return "memories"
    if head in ("/see", "/look"):
        return f"see {rest}"
    if head in ("/hear", "/listen"):
        return f"hear {rest}"
    return text[1:]


def chat():
    try:
        s, f = connect()
    except OSError:
        print(f"{PINK}{FACES['sorry']}{RESET} Mira isn't answering right now. She restarts herself within "
              "~10 seconds, so try `mira` again shortly.")
        return
    banner(f)
    try:
        while True:
            try:
                text = input(f"{BOLD}you ›{RESET} ").strip()
            except EOFError:
                break
            if not text:
                continue
            low = text.lower()
            if low in ("exit", "quit", "bye", "/exit", "/quit"):
                break
            if low in ("/help", "help", "?", "/?"):
                show_help()
                continue
            if low == "/face":
                banner(f)
                continue
            if low == "/clear":
                print("\033[2J\033[H", end="")
                banner(f)
                text = "__clear__"
            done = threading.Event()
            threading.Thread(target=thinking, args=(done,), daemon=True).start()
            try:
                reply, mood = ask(f, translate(text))
            except (OSError, ConnectionError, ValueError):
                try:
                    s, f = connect()
                    reply, mood = ask(f, translate(text))
                except (OSError, ConnectionError, ValueError):
                    reply, mood = "I lost the connection. I'm probably restarting, so try again in a few seconds.", "sorry"
            done.set()
            time.sleep(0.15)
            print(" " * 40, end="\r")
            if text != "__clear__":
                say(reply, mood)
    except KeyboardInterrupt:
        print()
    print(f"{DIM}{SHORT['happy']} bye! I'm still running in the background.{RESET}")


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "ask":
        try:
            _, f = connect()
            print(ask(f, translate(" ".join(sys.argv[2:])))[0])
        except OSError:
            print("Mira isn't answering right now.")
            sys.exit(1)
    else:
        chat()
