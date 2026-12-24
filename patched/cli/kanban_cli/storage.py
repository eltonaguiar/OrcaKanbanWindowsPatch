"""Where boards live: the central store, the registry of folders, the board files, the write lock
and the tab placeholder each registered folder holds."""

try:
    import fcntl
except ImportError:  # Windows: no fcntl; msvcrt.locking substitutes (exclusive only)
    fcntl = None
    import msvcrt
import json
import os
import re
import stat
import sys
import tempfile
import time

LOCK_WAIT = 30
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
# registry.json sits beside the boards, so no board takes its name.
RESERVED = {"registry"}
# The tab placeholder the Orca plugin opens (its custom editor matches the file name), in a folder
# that keeps itself out of git. It holds the folder's path, which binds the tab to this board.
PLACEHOLDER_DIR = ".agent-kanban"
PLACEHOLDER = "Agent Kanban"


def store():
    home = os.environ.get("KANBAN_HOME")
    if not home:
        return os.path.join(os.path.expanduser("~"), ".local", "share", "agent-kanban")
    if not os.path.isabs(home):
        sys.exit(f"kanban: KANBAN_HOME must be an absolute path, not {home}")
    return home


def registry_path():
    return os.path.join(store(), "registry.json")


def read_registry():
    try:
        with open(registry_path()) as f:
            data = json.load(f)
    except FileNotFoundError:
        return {}
    return {k: v for k, v in data.items() if isinstance(k, str) and valid_name(v)}


def settings_path():
    return os.path.join(store(), ".settings.json")


def read_settings():
    """The store's settings, shared by every board: {} when there is no file or it cannot be read."""
    try:
        with open(settings_path()) as f:
            data = json.load(f)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def sizes_on():
    """Whether sizes are on for every board of the store: only an explicit true counts."""
    return read_settings().get("sizes") is True


def set_sizes(on):
    """Turns the store's sizes on or off, written like the registry: under its lock, atomically."""
    os.makedirs(store(), exist_ok=True)
    lock = lock_file(settings_path())
    try:
        settings = read_settings()
        if on:
            settings["sizes"] = True
        else:
            settings.pop("sizes", None)
        write_json(settings_path(), settings, ".settings.")
    finally:
        lock.close()


def valid_name(name):
    return isinstance(name, str) and NAME.fullmatch(name) is not None and name not in RESERVED


def board_path(name):
    return os.path.join(store(), name + ".json")


def registered_at(d, registry):
    """The registered folder at or above d and its board name, or (None, None)."""
    while True:
        if d in registry:
            return d, registry[d]
        if os.path.dirname(d) == d:
            return None, None
        d = os.path.dirname(d)


# The board --board names: (registered folder, board file), set by main before any command runs.
BOARD = None


def roots_of(name, registry):
    """Every registered folder of the board called name, in order."""
    return sorted(root for root, n in registry.items() if n == name)


def named_board(name):
    """The registered folders and board file of the board called name, or a plain refusal."""
    if not valid_name(name):
        sys.exit(
            f'kanban: "{name}" cannot name a board (letters, digits, dot, dash, underscore; not "registry")'
        )
    roots = roots_of(name, read_registry())
    if not roots:
        sys.exit(f"kanban: no board named {name} is registered (kanban where names the board here)")
    path = board_path(name)
    if not os.path.exists(path):
        sys.exit(f"kanban: board {name} for {roots[0]} is missing; run kanban init there")
    return roots, path


def find_file():
    if BOARD:
        return BOARD[1]
    if os.environ.get("KANBAN_FILE"):
        return os.environ["KANBAN_FILE"]
    root, name = registered_at(os.path.realpath(os.getcwd()), read_registry())
    if not root:
        sys.exit(
            "kanban: no board is registered for this directory or its parents (kanban init registers a folder; KANBAN_FILE names a board file)"
        )
    path = board_path(name)
    if not os.path.exists(path):
        sys.exit(f"kanban: board {name} for {root} is missing; run kanban init there")
    return path


def load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def write_json(path, data, prefix):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=prefix)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")
    # Windows refuses the swap while another process has the target open without
    # FILE_SHARE_DELETE, which is what a reader of the board looks like there. The window is
    # microseconds, so retry briefly instead of failing a write another agent must repeat.
    for attempt in range(6):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if attempt == 5:
                os.unlink(tmp)
                raise
            time.sleep(0.02)


def lock_file(path, shared=False):
    # Held until the process exits (or the returned file is closed), so load through save is one
    # critical section. A shared lock lets other readers in and keeps writers out. Waits up to
    # LOCK_WAIT seconds for another writer, then gives up instead of hanging.
    lock = open(path + ".lock", "a+b" if not fcntl else "a")
    deadline = time.monotonic() + LOCK_WAIT
    while True:
        try:
            if fcntl:
                fcntl.flock(lock, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | fcntl.LOCK_NB)
            else:
                # Windows: msvcrt has no shared mode, so a shared lock degrades to exclusive.
                lock.seek(0)
                if os.fstat(lock.fileno()).st_size == 0:
                    lock.write(b"0" if "b" in lock.mode else "0")
                    lock.flush()
                    lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            return lock
        except (BlockingIOError, OSError):
            if time.monotonic() >= deadline:
                sys.exit(
                    f"kanban: another write held the board for {LOCK_WAIT}s; nothing was changed, try again"
                )
            time.sleep(0.05)


def write_placeholder(root):
    """<root>/.agent-kanban/Agent Kanban, holding the root, and a .gitignore that keeps the folder out of
    git. No write follows a symlink: the folder must be a real one, the .gitignore is created only
    when nothing has its name, and the placeholder replaces whatever has its name by a rename."""
    folder = os.path.join(root, PLACEHOLDER_DIR)
    if os.path.islink(folder):
        sys.exit(f"kanban: {folder} is a symlink; remove it and run kanban init again")
    os.makedirs(folder, exist_ok=True)
    try:
        fd = os.open(
            os.path.join(folder, ".gitignore"),
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
            0o644,
        )
    except FileExistsError:
        pass
    else:
        with os.fdopen(fd, "w") as f:
            f.write("*\n")
    path = os.path.join(folder, PLACEHOLDER)
    fd, tmp = tempfile.mkstemp(dir=folder, prefix=".placeholder.")
    with os.fdopen(fd, "w") as f:
        f.write(placeholder_text(root))
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)
    return path


def placeholder_ok(root):
    path = os.path.join(root, PLACEHOLDER_DIR, PLACEHOLDER)
    if os.path.islink(path) or not os.path.isfile(path):
        return False
    try:
        with open(path) as f:
            return json.load(f).get("root") == root
    except (OSError, ValueError, AttributeError):
        return False


def placeholder_text(root):
    return (
        json.dumps(
            {"root": root, "about": "Opens the Agent Kanban tab on this folder's board."}, indent=2
        )
        + "\n"
    )


def remove_placeholder(root):
    """Removes <root>/.agent-kanban: the placeholder, its .gitignore and any leftover temp file, then
    the folder. Anything else in it, or a symlink in its place, stays; answers why, or None."""
    folder = os.path.join(root, PLACEHOLDER_DIR)
    if os.path.islink(folder):
        return f"{folder} is a symlink, not the placeholder folder"
    if not os.path.isdir(folder):
        return None
    # Only what this tool wrote goes: a regular file whose text is exactly the tool's.
    ours = {PLACEHOLDER: placeholder_text(root), ".gitignore": "*\n"}
    for entry in os.listdir(folder):
        want = ours.get(
            entry, placeholder_text(root) if entry.startswith(".placeholder.") else None
        )
        path = os.path.join(folder, entry)
        if want is not None and exact_file(path, want):
            os.unlink(path)
    try:
        os.rmdir(folder)
    except OSError:
        return f"{folder} holds other files"
    print(f"kanban: removed {folder}")
    return None


def exact_file(path, text):
    """Whether path is a regular file (not a symlink) holding exactly text."""
    try:
        fd = os.open(
            path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        )
    except OSError:
        return False
    with os.fdopen(fd, "rb") as f:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return False
        want = text.encode()
        return f.read(len(want) + 1) == want


def select_board(name):
    """Makes the board called name the one find_file answers with."""
    global BOARD
    BOARD = named_board(name)
