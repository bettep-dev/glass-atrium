#!/usr/bin/env python3
"""Stand-in for the coding host in the suites of the host check: a program in the pseudo-terminal that shows what it was
started with, keeps every key it gets, and leaves processes behind the way a real host can. The file "mode" beside it
chooses how it behaves: idle, stubborn, quits, trust, sign-in, asks, calls. Asked for its version it says what the file "version" holds."""
import json, os, re, signal, subprocess, sys, termios, time, tty

HERE = os.path.dirname(os.path.realpath(__file__))
SCREENS = {"trust": "\x1b[2J\x1b[1;1HQuick\x1b[1;7Hsafety check: Is this a project you created or one you\x1b[2;1H\x1b[1mtrust?\x1b[0m\r\n",
           "sign-in": "\x1b[2J\x1b[3;1HSelect\x1b[3;8Hlogin\x1b[3;14Hmethod:"}
# a recorded message of the host before a call, with other names and numbers
MESSAGE = {"session_id": "0f54c2aa-9d1e-4b6f-8a37-5c1de2b09f43", "transcript_path": "/home/owner/record.jsonl", "cwd": "/home/owner/work",
           "scratchpad_dir": "/tmp/scratchpad", "prompt_id": "5b0f6d0e-6f0a-4a52-9f3c-2f1f6f1f7c11", "permission_mode": "default",
           "effort": {"level": "medium"}, "model": "a-model", "context_window": {"context_window_size": 1000000},
           "hook_event_name": "PreToolUse", "tool_use_id": "toolu_01"}


def add_pids(*pids):
    with open(f"{HERE}/pids", "a") as f:
        f.write("".join(f"{pid}\n" for pid in pids))


def ignore_signals():
    for name in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(name, signal.SIG_IGN)


def stay():
    while True:
        time.sleep(60)


def start_helper(role):
    return subprocess.Popen([sys.executable, os.path.realpath(__file__), role], start_new_session=role == "helper", stdin=subprocess.DEVNULL)


def get_fate(call, is_input_open):
    """What becomes of a call before any dialog. Exit 2 of a hook refuses it; every other end of a hook, one at its time limit
    included, lets it go on."""
    with open(sys.argv[sys.argv.index("--settings") + 1]) as f:
        groups = json.load(f).get("hooks", {}).get("PreToolUse", [])
    fate = "went on"
    for hook in [h for g in groups if re.fullmatch(g.get("matcher", ".*"), call["tool_name"]) for h in g["hooks"]]:
        run = subprocess.Popen(hook["command"], shell=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            run.stdin.write(json.dumps({**MESSAGE, **call}).encode())
            run.stdin.flush()
        except BrokenPipeError:
            fate = "was cut off"
            break
        if not is_input_open:
            run.stdin.close()
        try:
            if run.wait(hook["timeout"]) == 2:
                fate = "refused"
        except subprocess.TimeoutExpired:
            run.kill()
        fate += run.stdout.read().decode()
    return fate


# the helper stands in a session of its own and ends, so its child is left without a parent the run knows
if sys.argv[1:] == ["helper"]:
    ignore_signals()
    add_pids(os.getpid(), start_helper("orphan").pid)
    time.sleep(2.5)
    open(f"{HERE}/orphaned", "w").close()
    sys.exit()
if sys.argv[1:] == ["orphan"]:
    ignore_signals()
    stay()

profile = os.environ.get("CLAUDE_CONFIG_DIR", "")
if sys.argv[1:] == ["--version"]:
    with open(f"{HERE}/asked", "w") as f:
        f.write(profile)
    said = open(f"{HERE}/version").read()
    if not said:
        # longer than any test waits, and over by itself: no test knows this process
        time.sleep(60)
    print(said, end="")
    sys.exit()

mode = open(f"{HERE}/mode").read().strip()
# a key that came before this program is kept, not flushed
tty.setraw(0, termios.TCSANOW)
add_pids(os.getppid(), os.getpid())
if mode in ("stubborn", "asks"):
    ignore_signals()
if mode == "stubborn":
    start_helper("helper")
os.write(1, SCREENS.get(mode, "> ").encode())
open_files = [fd for fd in range(3, 10) if os.path.exists(f"/dev/fd/{fd}")]
with open(f"{HERE}/started.new", "w") as f:
    json.dump({"args": sys.argv[1:], "size": list(os.get_terminal_size()), "names": sorted(os.environ), "profile": profile,
               "folder": os.getcwd(), "open": open_files}, f)
os.rename(f"{HERE}/started.new", f"{HERE}/started")
# the file "calls" holds one call a line; is_input_open in it → the host does not close the hook's input
if mode == "calls":
    with open(f"{HERE}/calls") as calls, open(f"{HERE}/fates", "w") as fates:
        for call in map(json.loads, calls):
            is_input_open = call.pop("is_input_open", False)
            fates.write(f"{call['tool_name']} {get_fate(call, is_input_open)}\n")
if mode in ("quits", "calls"):
    sys.exit()
# the way a hook of the session asks: a program below the host, once for each call
while mode == "asks":
    answer = subprocess.run(["/bin/bash", "-p", f"{HERE}/ask"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE).stdout
    with open(f"{HERE}/answers", "ab") as f:
        f.write(answer)
while True:
    try:
        keys = os.read(0, 99)
    except OSError:
        keys = b""
    if not keys:
        stay()
    with open(f"{HERE}/typed", "ab") as f:
        f.write(keys)
