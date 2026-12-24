# Agent Kanban on Windows — seven fixes

Target: `lucas-caribe/agent-kanban` **0.14.0**, upstream commit `e01837d4eefd03ad53a6cdb89fd3645c47b5860a`.
Host: Windows 10.0.26300, Node v26.15.1, CPython 3.11.9, Git Bash. Orca 1.4.321.

The plugin advertises Windows support but does not start there: the CLI imports POSIX-only modules at
import time, the standard streams are cp1252, and the launcher is never written. Below: what breaks,
why, the fix, and the observed evidence. Patches are in `patches/`, whole patched files in `patched/`.

---

## 0. Why you cannot just edit the installed plugin

**Orca hash-verifies an installed plugin folder.** The folder name *is* the expected content hash:

```
AppData/Roaming/orca/plugins/lucas-caribe.agent-kanban/2e021732ed495aad8cc226dc1e20e5596dd3f61cb0a7b6ff9239c0961d7a00f1/
```

Any edit — including adding a `.bak` or letting Python write `__pycache__` — makes the worker refuse
to start:

```
worker failed to start: … content hash mismatch (expected 2e021732…, got 3d4c7be1…)
```

After the third failure the plugin is marked `errored after repeated failures` and the board panel
disappears. The board "came back for a second, then vanished" is this, every time.

**Use a development plugin instead.** Copy the installed folder, load it with `orca plugin dev
load`, and keep the copy's `publisher` so its key *overrides* the installed one rather than adding a
second panel:

```bash
cp -r "<installed plugin folder>" "$HOME/dev-plugins/agent-kanban"
# orca-plugin.json in the copy: keep publisher "lucas-caribe"  => key lucas-caribe.agent-kanban
orca plugin dev load "$HOME/dev-plugins/agent-kanban" --approve <fingerprint>
orca plugin list    # lucas-caribe.agent-kanban 0.14.0 running trusted-worker, dev
```

The registration is persisted on disk, so it survives an Orca restart (`profile-state.db`,
`domain = settings`, `payload.devPluginPaths`).

---

## 1. `import fcntl` fails on Windows — the CLI cannot start at all

`cli/kanban_cli/storage.py:4`

```
ModuleNotFoundError: No module named 'fcntl'
```

Every command dies, so the panel shows nothing.

**Fix.** Guard the import and use `msvcrt`, which has the same file-lock idea with different syntax.
`msvcrt` has **no shared mode**, so a shared lock degrades to exclusive on Windows — recorded in the
code, not worked around. The lock file is opened `a+b` and given one byte, because `msvcrt.locking`
locks a byte range and refuses a zero-length file.

```python
try:
    import fcntl
except ImportError:
    fcntl = None
    import msvcrt
```

`lock_file()` then takes `msvcrt.locking(fd, LK_NBLCK, 1)` and catches `(BlockingIOError, OSError)`.

## 2. `os.O_DIRECTORY` / `O_NOFOLLOW` / `dir_fd` do not exist on Windows

`cli/kanban_cli/images.py:22,60,90,127` — the first three are evaluated at **import** time, so the
module raises at import and takes the CLI with it. Line 90 is inside `open_folder()`, so it kills
every `note --image`:

```
  File "…/kanban_cli/commands.py", line 223, in cmd_note
  File "…/kanban_cli/images.py", line 124, in added_images
  File "…/kanban_cli/images.py", line 90, in open_folder
AttributeError: module 'os' has no attribute 'O_DIRECTORY'
```

**Why the flags alone are not enough.** Lines 22, 60 and 127 are only the constants. The whole
image path is built on `dir_fd=`: `os.mkdir(name, dir_fd=fd)` at 95, `os.open(name, dir_fd=fd)` at
98 and 128, `os.unlink(name, dir_fd=fd)` at 166, `os.rmdir(name, dir_fd=fd)` at 168. Windows has no
`dir_fd` at all, and `os.open(<a folder>, os.O_RDONLY)` — the stand-in a flag shim needs — is
`PermissionError [Errno 13]` on this host. Substituting `getattr(os, "O_DIRECTORY", 0)` therefore
gets you a CLI that imports and a `--image` that still dies.

**Fix.** `open_folder()` keeps its POSIX body and, where `os.O_DIRECTORY` is missing, walks joined
paths instead, resolving each step and refusing any that is a symlink or resolves anywhere but to
itself (a Windows *junction* is not a symlink to `os.path.islink`, which is why the resolve is
needed). `in_folder()`/`dir_of()` then supply the argument pair `os.open`/`os.unlink`/`os.rmdir`
want, so the POSIX call sites stay single. A refused step ends as
`kanban: files/<board>/<card> is a symlink or junction, not a plain folder; nothing was changed`
rather than a traceback, and the board is not written.

Verified on Windows 10.0.26300 / CPython 3.11.9 against a throwaway `KANBAN_HOME`:

| case | result |
|---|---|
| `note proj-1 "n" --image icon.png` | `proj-1: noted`; copy at `files/proj/proj-1/<hex>.png` |
| `show proj-1` | lists `image: <store>\\files/proj/proj-1/<hex>.png` |
| `delete proj-1` | copy and `files/proj/proj-1/` removed, `files/proj` left |
| `files/<board>` replaced by a junction | refused with the message above; target folder empty; card has no `images` |
| `note` without `--image` | unaffected |
| POSIX (WSL, CPython 3.12) same suite | identical results, including the symlink refusal |

## 3. cp1252 file I/O — `UnicodeEncodeError` on any non-Latin card

`storage.py:load()` / `write_json()` used bare `open()`, which on Windows picks the ANSI code page.

**Fix.** `encoding="utf-8"` on both. The board file is UTF-8 JSON; nothing else is correct.

## 4. `os.replace()` raises `PermissionError` while a reader holds the target

Windows refuses the swap if another process has the file open without `FILE_SHARE_DELETE` — and the
Orca panel polls the board constantly, so this is the common case, not a rare one.

**Fix.** Six attempts, 20 ms apart; on the last, `os.unlink(tmp)` then re-raise.

## 5. stdout/stderr are cp1252 — `list` crashes while printing a card

```
File "...\cli\kanban", line 29, in run
  main(sys.argv[1:])
File "...\cli\kanban_cli\cli.py", line 118, in main
  out.write(printed)
UnicodeEncodeError: 'charmap' codec can't encode characters in position 282-284
```

The write fails *after* the board was read correctly, so this looks like a data bug and is not.

**Fix.** In `run()`, before anything else:

```python
for stream in (sys.stdout, sys.stderr):
    try:
        stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass
```

The worker decodes child output as UTF-8, so this is also what makes a non-Latin title arrive intact
through the panel.

## 6. The CLI launcher is never written (`0o022` check)

`src/agents.ts:~93` — writing the `kanban` launcher was gated on the folder not being world-writable:

```ts
if (st.mode & 0o022) { /* warn, skip */ }
```

Node reports `0o666` for **every** Windows directory, so the condition was always true and the
launcher was never created. Everything downstream that calls `kanban` then fails.

**Fix.**

```ts
if (process.platform !== 'win32' && st.mode & 0o022) {
```

The check is a POSIX permissions guard; it has no meaning where permissions are synthesized.

## 7. "Send to agent" rejects every Windows path

`src/send.ts` — the prompt interpolates the CLI path into a shell command, so it must be one plain
word. The check was:

```ts
const PLAIN_PATH = /^~?[A-Za-z0-9._/+@-]+$/
```

A Windows launcher is `C:\Users\…\bin\kanban`: it contains `:` and `\`, so the send threw
`The kanban CLI path … has characters a prompt cannot carry as one word` for every card.

**Fix.** `shownPath()` rewrites `\` to `/` (CMD, PowerShell and bash all read `C:/x/y` as one word,
and `\` is an escape character in some shells), and `PLAIN_PATH` accepts `:` and `/`. `~` is *not*
substituted on Windows: CMD does not expand it. The `KANBAN_HOME` store path goes through the same
rewrite.

---

## 8. `findOrcaCli` has no Windows candidate: `canChat` is always false

`src/send.ts` — before a chat can be offered, the worker must find Orca's command line. Every
candidate was POSIX-shaped:

```ts
const candidates = [
  env.ORCA_CLI_COMMAND,
  env.ORCA_CLI_BIN_DIR && join(env.ORCA_CLI_BIN_DIR, 'orca'),
  platform === 'linux' && env.ORCA_USER_DATA_PATH && join(env.ORCA_USER_DATA_PATH, 'linux-orca-cli-shim', 'orca'),
  platform === 'linux' && join(home, '.config', 'orca', 'linux-orca-cli-shim', 'orca'),
]
for (const c of candidates) if (c && isAbsolute(c) && !SCREEN_READERS.includes(c) && usable(c)) return c
if (platform !== 'win32') return null          // <- Windows returned here, always
```

On Windows neither variable is usable: Orca *empties* `ORCA_CLI_COMMAND` for a local session, sets
`ORCA_CLI_BIN_DIR` on every platform **except** win32, and the worker's own PATH holds no
`resources\bin` (its log prints the PATH it was given). So the loop never matched and the function
returned `null` on the one platform where the panel exists: **Send to agent** could never offer a
chat; only the host's "launch a terminal" path worked.

**Fix.** Derive the CLI from the running binary, and keep PATH as the developer-build fallback:

```ts
const beside = p.join(p.dirname(execPath), 'resources', 'bin')   // …\Programs\orca\resources\bin
const own = ['orca.exe', 'orca.cmd'].map((n) => p.join(beside, n)).find(usable)
return own ?? orcaOnPath(env, usable)
```

`orca.exe` is tried first because `execFile` refuses a `.cmd` (Node ≥ 18.20). What makes this exact
rather than a guess: the worker *is* `…\Programs\orca\Orca.exe`, so `resources/bin` is its own
sibling — confirmed in the worker log as
`orca CLI: C:/Users/…/Programs/orca/resources/bin/orca.exe`.

---

## 9. `worktreeSelector` refuses every Windows workspace id

`src/send.ts` — a chat targets `id:<workspaceId>`, and every workspace id on Windows is
`<repo>::C:\Users\…`. The selector was validated with:

```ts
/^[A-Za-z0-9-]+::\/\S.*$/          // a POSIX path after `::`, mandatory
```

So every send to an existing chat or a new agent threw *"Orca's command line cannot name
workspace …"* before the CLI ran. Both spellings are real ids to Orca —
`orca worktree show --worktree "id:<repo>::C:\Users\…"` **and** the `C:/Users/…` form both answer
`{ok: true}` — so the regex now takes either:

```ts
/^[A-Za-z0-9-]+::(?:[A-Za-z]:[\\/]|\/)\S.*$/
```

Backslashes are passed through verbatim: the host API's workspace id is the backslash form, and
rewriting it is what made the lookup fail.

---

## 10. The prompt builder validates the raw path and kills the send test file

`src/send.ts` — `buildPrompt()` interpolates the CLI path into a shell command and refuses one that
is not a single plain word. It validated its argument **as given**, while a Windows path is a
backslash path until `shownPath()` runs:

```ts
if (!PLAIN_PATH.test(cli)) throw new Error(`The kanban CLI path ${cli} has characters …`)
…
return `… first run ${env}${cli} prime …`          // <- and emits the rewritten form
```

Any caller holding the raw `C:\…\bin\kanban` was refused. That is the worker (`shownPath()` wrapped
it at the call site) *and* `src/send.test.ts`, which builds its constant prompt at module scope:

```
Error: The kanban CLI path C:\…\Temp\kanban-send-store-RDl41p\bin\kanban has characters a
       prompt cannot carry as one word
    at buildPrompt (src\send.ts:71:18)
    at <anonymous> (src\send.test.ts:373:23)
```

A module-scope throw aborts the whole file, so **on Windows `send.test.ts` contributed zero tests**;
its 46 cases were invisible in every earlier count here and in the pristine tree.

**Fix.** `buildPrompt` normalises its own argument — it validates and emits the same shown form — and
the worker call site drops its redundant wrapper:

```ts
const cliShown = shownPath(cli)
if (!PLAIN_PATH.test(cliShown)) throw new Error(…)
```

**Same class, two more host-bound assertions.** With the file finally loading, two cases failed for
reading `process.platform` instead of the platform they were describing:

- `shownPath()` now takes `platform` (default `process.platform`); the `~` case passes `'linux'`.
- `findOrcaCli()` joined its POSIX candidates with the host `path.join`, so on Windows it produced
  `\opt\shim\orca` and then refused it as non-absolute. It now joins with `win32` or `posix` to
  match the `platform` argument (the win32 PATH scan always uses `win32`).

---

## Verification

Each line is an observed run on the host above, not an inference.

**CLI, real CPython, `-I` isolated mode**

```
$ python3 -I <dev>/cli/kanban --board Home add Home "café 日本語 ✓ probe" --model omp
Home-11
$ python3 -I <dev>/cli/kanban --board Home list -a
rc 0 | unicode present: True | err:
$ python3 -I <dev>/cli/kanban --board Home show Home-11 --json
rc 0 | utf8 ok: True
$ python3 -I <dev>/cli/kanban --board Home delete Home-11
0
```

Before fix 5 the same `list` exited 1 with the `UnicodeEncodeError` above.

**The path the panel actually uses** (the worker, not the CLI directly)

```
$ orca plugin dev request lucas-caribe.agent-kanban kanban.list \
    --data '{"board":"C:\\Users\\zerou\\.local\\share\\agent-kanban\\Home.json"}' --json
ok True  n 3
unicode in worker output: True
  -> 'worker unicode probe — ✓'
```

**`send.ts`, unit-level, node 26 running the TypeScript directly**

```
shownPath launcher: C:/Users/zerou/.local/share/agent-kanban/bin/kanban
PROMPT: Board card Home-1: first run KANBAN_HOME=C:/Users/…/agent-kanban C:/Users/…/bin/kanban prime …
posix:  Board card web-96: first run ~/Documents/agent-kanban/cli/kanban prime …   (unchanged)
rejected as before: The kanban CLI path /x/kan ban has characters a prompt canno…
rejected as before: The kanban CLI path /x/$(id) has characters a prompt cannot…
```

**No regressions in the plugin's own suite** (`orca plugin test .`, run on both trees back to back)

```
pristine 0.14.0 : 817 pass / 391 fail
patched         : 830 pass / 477 fail
```

The counts differ **only** because `src/send.test.ts` now loads: fix 10 removed the module-scope
throw, which adds 13 passes and exposes the 46 cases that had never run. Every one of those 46 fails
on the same pre-existing cause as its neighbours — the harness writes an extensionless `python3`
stub, which Windows cannot execute (`spawn …\python3 ENOENT`). Diffing failure names
pristine-vs-patched leaves **zero** new failures outside that class. The suite cannot go green on
Windows without fixing the harness (out of scope for a plugin patch).

**Send to agent, end to end** (`kanban.sendPreview` then `kanban.send` through the worker)

```
PREVIEW ok, canChat: True targets: 25
TARGET:  new:omp:<workspace>::C:\Users\zerou\orca\projects\Home
SEND rc: 0
  "ok": true, "started": { "surface": "chat", "delivery": "delivered" }
card  -> progress
session -> {"kind":"chat","via":"sent","agent":"omp","chat":"1bd11d7c-…"}
orca agent list -> 'Home-48 scratch: send path probe'  omp  working
worker log      -> orca CLI: C:/Users/…/Programs/orca/resources/bin/orca.exe
```

Before fixes 8–10 the preview answered `canChat: false` and a send threw the workspace-selector
error, so this is the first run of the whole path on Windows.

**Launcher and shells**

```
orca plugin logs   -> the "mode 666 … run chmod 755" warning is gone
Git Bash           -> ~/.local/bin/kanban --board Home list   => cards listed
CMD                -> %USERPROFILE%\.local\share\agent-kanban\bin\kanban.cmd --board Home list => rc 0
```

The POSIX launcher is written by the plugin at each start and execs `python3 -I "<cli>"`. The CMD
wrapper reads the CLI path out of that file (`findstr /b "cli="`) instead of hardcoding it, so the
two cannot drift when Orca rewrites the launcher.

---

## Files

| file | fix |
|---|---|
| `cli/kanban` | 5 — UTF-8 stdio |
| `cli/kanban_cli/storage.py` | 1, 3, 4 — `fcntl`/`msvcrt`, UTF-8, `os.replace` retry |
| `cli/kanban_cli/images.py` | 2 — `O_*` shims plus a joined-path `open_folder` for the missing `dir_fd` |
| `src/agents.ts` | 6 — skip `0o022` on win32 |
| `src/send.ts` | 7, 8, 9 — drive paths in the prompt, CLI discovery, Windows `::` selector |
| `src/worker.ts` | 10 — call site passes the raw CLI path |
| `src/send.test.ts` | 10 — the `~/` case and the `::C:\…` selectors pinned |

MIT, same as upstream. `patched/` is the whole file, `patches/` is a unified diff against
`e01837d4`.
