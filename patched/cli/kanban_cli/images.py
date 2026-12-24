"""The images on card notes: each is a copy in the store, at files/<board>/<card-id>/<name>, and the
card's "images" list names it ({"note": <the note's place in "notes", from 0>, "path": <relative to
the store>}). Notes stay plain strings, so a CLI that does not know images reads the same board.

Every folder on the way is opened without following symlinks, and files are made and removed through
the open folder, so nothing outside files/ is ever written or deleted. Windows has neither
O_DIRECTORY nor dir_fd, so there a folder is a joined path that is checked at every step instead."""

import errno
import json
import os
import secrets
import stat
import sys
from contextlib import contextmanager

from kanban_cli.board import archive_path
from kanban_cli.storage import load, store, valid_name

FILES = "files"
MAX_MB = 10
MAX_BYTES = MAX_MB * 1024 * 1024
FOLDER_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)


def image_flags(words):
    """(the words without the --image flags, the paths they name). A word --image takes the word
    after it, --image=<path> holds its own."""
    rest, paths, i = [], [], 0
    while i < len(words):
        w = words[i]
        if w == "--image" or w.startswith("--image="):
            path = w[len("--image=") :] if w != "--image" else "".join(words[i + 1 : i + 2])
            if not path:
                sys.exit(
                    "kanban: --image needs the path of an image (a text that starts a word with it goes after --)"
                )
            paths.append(path)
            i += 1 if w != "--image" else 2
        else:
            rest.append(w)
            i += 1
    return rest, paths


def image_type(data):
    """The file extension for an image's first bytes, or None when they are no PNG, JPEG or WebP."""
    if data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR":
        return "png"
    if data[:3] == b"\xff\xd8\xff":
        return "jpg"
    if data[:4] == b"RIFF" and data[8:15] == b"WEBPVP8":
        return "webp"
    return None


def read_image(path):
    """(the bytes, the extension) of the image at path, or a refusal."""
    try:
        # Non-blocking, so a named pipe is refused below instead of waited on.
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0))
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            sys.exit(f"kanban: --image {path} is not a file; nothing was changed")
        with os.fdopen(fd, "rb") as f:
            data = f.read(MAX_BYTES + 1)
    except (OSError, ValueError) as e:
        why = getattr(e, "strerror", None) or e
        sys.exit(
            f"kanban: cannot read --image {path} ({why}); nothing was changed (a text that "
            "mentions --image goes after --)"
        )
    ext = image_type(data)
    if ext is None:
        sys.exit(f"kanban: --image {path} is not a PNG, JPEG or WebP image; nothing was changed")
    if len(data) > MAX_BYTES:
        sys.exit(f"kanban: --image {path} is over {MAX_MB} MB; nothing was changed")
    return data, ext


def board_name(path):
    """The name of the board at path, or None for a board outside the store: it has no images. The
    folder is resolved as the system opens it, a symlink before the .. after it."""
    name = os.path.basename(path)[: -len(".json")] if path.endswith(".json") else ""
    in_store = os.path.realpath(os.path.dirname(path)) == os.path.realpath(store())
    return name if in_store and valid_name(name) else None


def in_folder(folder, name):
    """The bare name for a folder held open as a directory (dir_fd, POSIX), the joined path for one
    named by its path (Windows, which has no dir_fd)."""
    return name if isinstance(folder, int) else os.path.join(folder, name)


def dir_of(folder):
    """The dir_fd for a folder held open as a directory, None for one named by its path."""
    return folder if isinstance(folder, int) else None


@contextmanager
def open_folder(names, create=False):
    """The store's folder names[0]/names[1]/... as an open directory, never through a symlink."""
    if not hasattr(os, "O_DIRECTORY"):
        # Windows: no O_DIRECTORY to open a folder with and no dir_fd to work below it, so each step
        # is a joined path, refused unless it is a folder and not a symlink before anything is made
        # in or removed from it.
        path = os.path.realpath(store())
        for name in names:
            above = path
            path = os.path.join(above, name)
            if create:
                try:
                    os.mkdir(path, 0o700)
                except FileExistsError:
                    pass
            real = os.path.realpath(path)
            # A junction is not a symlink to islink, so the step is also refused when it resolves
            # anywhere but to itself.
            if (
                os.path.islink(path)
                or not os.path.isdir(path)
                or (os.path.normcase(real) != os.path.normcase(os.path.join(above, name)))
            ):
                raise NotADirectoryError(errno.ENOTDIR, os.strerror(errno.ENOTDIR), path)
        yield path
        return
    fd = os.open(store(), os.O_RDONLY | os.O_DIRECTORY)
    try:
        for name in names:
            if create:
                try:
                    os.mkdir(name, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            below = os.open(name, FOLDER_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = below
        yield fd
    finally:
        os.close(fd)


@contextmanager
def added_images(path, target, sources):
    """Copies the images at sources into target's folder and records them on its newest note; the
    caller saves the board inside the block. A refused image stops before anything is written, and
    when the save fails, the copies the board files do not name are removed (one that failed after it
    wrote the archive has recorded them)."""
    if not sources:
        yield
        return
    names = (FILES, board_name(path), target["id"])
    if not all(map(valid_name, names)):
        sys.exit(
            f"kanban: --image needs a board in the store and a plain card id, not {target['id']} "
            f"in {path}; nothing was changed"
        )
    images = [read_image(p) for p in sources]
    made = []  # the copies' paths, relative to the store
    try:
        with open_folder(names, create=True) as folder:
            for data, ext in images:
                name = f"{secrets.token_hex(8)}.{ext}"
                flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
                fd = os.open(in_folder(folder, name), flags, 0o600, dir_fd=dir_of(folder))
                made.append("/".join((*names, name)))
                with os.fdopen(fd, "wb") as f:
                    f.write(data)
        note = len(target["notes"]) - 1
        target.setdefault("images", []).extend({"note": note, "path": image} for image in made)
        yield
    except BaseException as e:
        drop_unnamed(path, made)
        if isinstance(e, NotADirectoryError):
            sys.exit(
                f"kanban: {FILES}/{names[1]}/{names[2]} is a symlink or junction, not a plain "
                "folder; nothing was changed"
            )
        if isinstance(e, OSError):
            sys.exit(f"kanban: could not save the note with its image ({e})")
        raise


def drop_unnamed(path, images):
    """Deletes the files at images (paths relative to the store) that the board at path no longer
    names, then their folders once empty. The caller holds the board's lock. The paths may come from
    a hand-edited board, so only files/<this board>/<folder>/<name> is taken, and a name found
    anywhere in either board file, in any case, keeps its file. Nothing goes when a board file
    cannot be read."""
    board = board_name(path)
    if not images or board is None:
        return
    try:
        text = "".join(
            json.dumps(load(p), ensure_ascii=False) for p in (path, archive_path(path))
        ).lower()
    except (OSError, ValueError) as e:
        print(f"kanban: the images were left in {store()}/{FILES} ({e})", file=sys.stderr)
        return
    for image in dict.fromkeys(images):
        parts = image.split("/")
        if len(parts) != 4 or parts[:2] != [FILES, board] or not all(map(valid_name, parts[2:])):
            continue
        if parts[3].lower() in text:
            continue
        try:
            with open_folder(parts[:3]) as folder:
                os.unlink(in_folder(folder, parts[3]), dir_fd=dir_of(folder))
            with open_folder(parts[:2]) as above:
                os.rmdir(in_folder(above, parts[2]), dir_fd=dir_of(above))
        except OSError as e:
            if e.errno not in (errno.ENOENT, errno.ENOTEMPTY, errno.EEXIST):
                print(f"kanban: could not remove {store()}/{image} ({e})", file=sys.stderr)


def images_of(card, note=None):
    """The paths, relative to the store, of the images on the card's note at that place, or of all
    the card's images."""
    held = card.get("images")
    return [
        x["path"]
        for x in (held if isinstance(held, list) else [])
        if isinstance(x, dict) and note in (None, x.get("note")) and isinstance(x.get("path"), str)
    ]
