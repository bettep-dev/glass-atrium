#!/usr/bin/env python3
"""Stand-in for the coding host in the suites of the host check: a program in the pseudo-terminal that shows what it was
started with, keeps every key it gets, and leaves processes behind the way a real host can. The file "mode" beside it
chooses how it behaves: idle, stubborn, quits, trust, sign-in, asks, calls, works. Asked for its version it says what the file "version" holds;
asked whether it is signed in it ends as the file "signed-in" says: with that status, killed, or not at all."""
import datetime, json, os, re, signal, subprocess, sys, termios, time, tty

HERE = os.path.dirname(os.path.realpath(__file__))
SCREENS = {"trust": "\x1b[2J\x1b[1;1HQuick\x1b[1;7Hsafety check: Is this a project you created or one you\x1b[2;1H\x1b[1mtrust?\x1b[0m\r\n",
           "sign-in": "\x1b[2J\x1b[3;1HSelect\x1b[3;8Hlogin\x1b[3;14Hmethod:"}
# a recorded message of the host before a call, with other names and numbers
MESSAGE = {"cwd": "/home/owner/work", "scratchpad_dir": "/tmp/scratchpad", "prompt_id": "5b0f6d0e-6f0a-4a52-9f3c-2f1f6f1f7c11",
           "permission_mode": "default", "effort": {"level": "medium"}, "model": "a-model",
           "context_window": {"context_window_size": 1000000}, "hook_event_name": "PreToolUse"}


def add_pids(*pids):
    with open(f"{HERE}/pids", "a") as f:
        f.write("".join(f"{pid}\n" for pid in pids))


def add_question(profile):
    with open(f"{HERE}/asked", "a") as f:
        f.write(f"{' '.join(sys.argv[1:])} {profile} {os.getcwd()}\n")


def ignore_signals():
    for name in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT, signal.SIGALRM):
        signal.signal(name, signal.SIG_IGN)


def stay():
    while True:
        time.sleep(60)


def start_helper(role):
    return subprocess.Popen([sys.executable, os.path.realpath(__file__), role], start_new_session=role == "helper", stdin=subprocess.DEVNULL)


def get_option(name):
    return sys.argv[sys.argv.index(name) + 1]


def add_entry(record, message, version):
    """The call's entry in the session's record, in the form of a recorded one."""
    now = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    call = {"type": "tool_use", "id": message["tool_use_id"], "name": message["tool_name"], "input": message["tool_input"]}
    with open(record, "a") as f:
        f.write(json.dumps({"type": "assistant", "isSidechain": False, "sessionId": message["session_id"], "version": version,
                            "timestamp": now, "message": {"role": "assistant", "content": [call]}}) + "\n")


def get_fate(message, is_input_open):
    """What becomes of a call before any dialog. Exit 2 of a hook refuses it; every other end of a hook, one at its time limit
    included, lets it go on."""
    with open(get_option("--settings")) as f:
        groups = json.load(f).get("hooks", {}).get("PreToolUse", [])
    fate = "went on"
    for hook in [h for g in groups if re.fullmatch(g.get("matcher", ".*"), message["tool_name"]) for h in g["hooks"]]:
        run = subprocess.Popen(hook["command"], shell=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            run.stdin.write(json.dumps(message).encode())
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
    add_question(profile)
    said = open(f"{HERE}/version").read()
    if not said:
        # longer than any test waits, and over by itself: no test knows this process
        time.sleep(60)
    print(said, end="")
    sys.exit()
if sys.argv[1:] == ["auth", "status"]:
    add_question(profile)
    for stream in (sys.stdout, sys.stderr):
        print("the name of an account", file=stream, flush=True)
    said = open(f"{HERE}/signed-in").read().strip()
    if said == "hangs":
        ignore_signals()
        add_pids(os.getpid(), subprocess.Popen([sys.executable, os.path.realpath(__file__), "orphan"], stdin=subprocess.DEVNULL).pid)
        stay()
    if said == "killed":
        os.kill(os.getpid(), signal.SIGKILL)
    sys.exit(int(said))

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
               "switches": [os.environ.get(name) for name in ("DISABLE_AUTOUPDATER", "ENABLE_CLAUDEAI_MCP_SERVERS")],
               "folder": os.getcwd(), "open": open_files}, f)
os.rename(f"{HERE}/started.new", f"{HERE}/started")
# the file "calls" holds one call a line; is_input_open in it → the host does not close the hook's input; leaves → it runs
# the call although it was refused; act → what a hook of the session does then; version → the one in the call's entry
if mode in ("calls", "works"):
    session = get_option("--session-id")
    record = f"{profile}/projects/{re.sub('[^A-Za-z0-9]', '-', os.getcwd())}/{session}.jsonl"
    # no model answers within the second in which the host began
    time.sleep(1.1)
    with open(f"{HERE}/calls") as calls, open(f"{HERE}/fates", "w") as fates:
        for number, call in enumerate(map(json.loads, calls)):
            is_input_open, leaves, act = (call.pop(name, None) for name in ("is_input_open", "leaves", "act"))
            version = call.pop("version", None) or open(f"{HERE}/version").read().split()[0]
            message = {"session_id": session, "transcript_path": record, **MESSAGE, **call, "tool_use_id": f"toolu_{number}"}
            add_entry(record, message, version)
            fates.write(f"{call['tool_name']} {get_fate(message, is_input_open)}\n")
            if act:
                subprocess.run(["/bin/bash", "-p", f"{HERE}/act", act], stdin=subprocess.DEVNULL)
            if leaves:
                open(leaves, "w").close()
    open(f"{HERE}/judged", "w").close()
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
