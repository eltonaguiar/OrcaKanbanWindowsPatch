# OrcaKanbanWindowsPatch

Working Windows patches for the Orca **Agent Kanban** plugin (`lucas-caribe.agent-kanban` 0.14.0,
upstream commit `e01837d4`), kept here until they land upstream.

The plugin is broken on Windows in ways that all present as "the board is empty": the CLI cannot
import, the launcher is never written, printing any non-Latin card title raises, and **Send to
agent** can never reach a chat. Ten fixes, each with the observed error and the verification run:

**→ [WINDOWS-FIX.md](WINDOWS-FIX.md)**

## Quick start

Do **not** edit the installed plugin folder — Orca checks its content hash against
`plugins.lock.json` and kills the worker on any edit, extras like `.bak` and `__pycache__` included.

```bash
cp -r "$APPDATA/orca/plugins/lucas-caribe.agent-kanban/<hash>" "$HOME/dev-plugins/agent-kanban"
cd "$HOME/dev-plugins/agent-kanban"
for p in /path/to/this/repo/patches/*.patch; do patch -p1 -s < "$p"; done
orca plugin dev load "$HOME/dev-plugins/agent-kanban"
orca plugin list          # expect: running, dev
```

Use `patch` (Git for Windows ships one at `C:/Program Files/Git/usr/bin/patch.exe`), not `git apply`.
With `core.autocrlf=true` — the Windows default — `git apply` rewrites the patched files to CRLF, which
puts `\r` into Python and TypeScript sources. `patch -p1` reproduces `patched/` byte for byte; that is
how these were verified. Or just copy the files from `patched/` over the copies in the dev plugin.

Keep `publisher: "lucas-caribe"` in the copy's `orca-plugin.json`: that makes the dev plugin's key
identical to the installed one, so it overrides the panel instead of adding a second one.

## Layout

```
patches/    unified diffs against upstream e01837d4, one per file (patch -p1)
patched/    the whole patched file, for reading or copying by hand
```

| file | what was broken |
|---|---|
| `cli/kanban` | stdout is cp1252 → `UnicodeEncodeError` printing any non-Latin title |
| `cli/kanban_cli/storage.py` | `import fcntl`; cp1252 file I/O; `os.replace` `PermissionError` |
| `cli/kanban_cli/images.py` | `os.O_DIRECTORY` / `O_NOFOLLOW` / `dir_fd` absent → import-time crash, and `--image` dies at `open_folder()` |
| `src/agents.ts` | `st.mode & 0o022` is always true on Windows → launcher never written |
| `src/send.ts` | "Send to agent" rejects every `C:\…` path; the CLI is never found; the `::` selector rejects every Windows workspace id |
| `src/worker.ts`, `src/send.test.ts` | the prompt builder refuses the raw path it is handed |

## Status

- Verified on Windows 10.0.26300 / Orca 1.4.321 / Node 26 / CPython 3.11.9: CLI, worker path,
  Git Bash, CMD, UTF-8 round-trip, and **Send to agent end to end** — preview `canChat: true`,
  `kanban.send` → `delivery: "delivered"`, card moved to progress, live chat on `orca agent list`.
- Plugin suite: pristine 817 pass / 391 fail, patched 830 / 477. The difference is entirely
  `src/send.test.ts` loading again (fix 10) and exposing 46 cases that had never run; every one of
  them fails on the suite's own `python3 ENOENT` stub, and **zero** failures are new in any other
  class. The harness cannot go green on Windows — no extensionless `python3` stub is executable.
- Not yet upstreamed. Upstream is MIT, same as this repo's copy of its licence.

Linux and macOS are unaffected by every patch: each is either a platform guard or adds an argument
POSIX already accepted.
