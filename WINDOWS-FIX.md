# Agent Kanban on Windows — twelve fixes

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


## 11. The plugin names a launcher CMD and PowerShell cannot run

`src/agents.ts` — the plugin writes one launcher, `~/.local/share/agent-kanban/bin/kanban`, which
starts with `#!/bin/sh`. That is the path the skill text, every prompt and the terminal all hand out
(`launcherPath()` → `agentCli()` in `src/worker.ts`). Windows cannot execute it, and it fails
**silently**:

```
PS> & 'C:\Users\me\.local\share\agent-kanban\bin\kanban' list
PS>                                       # no output, no error, $LASTEXITCODE empty
PS> & 'C:\Users\me\.local\share\agent-kanban\bin\kanban' list | Select-Object -First 2
InvalidOperation: Cannot run a document in the middle of a pipeline
```

PowerShell hands the extensionless file to `ShellExecute`, which reports "success" for a document it
never ran. So every agent told to run `kanban …` on Windows gets an empty board and an exit code of
nothing — the same symptom as an empty board, with no error to search for.

**Fix.** Write a second launcher beside it, from the same `cli` value, and name that one on Windows:

- `launcherCmdPath(store)` = `<store>/bin/kanban.cmd`; `writeLauncher` writes it from `launcherText`'s
  own argument, second, so a reader never finds a `.cmd` whose script is not there yet.
- `agentLauncher(store, platform)` returns the `.cmd` when `platform === 'win32'` and it exists, and
  `launcherPath(store)` everywhere else; `agentCli()` in `src/worker.ts` uses it, so the skill text,
  the prompt and the terminal all name the launcher that actually runs.
- Store lines are omitted when the store is the default, exactly as in `launcherText`, so a caller's
  `KANBAN_HOME` wins untouched.

The batch file has **no `( … )` block and no delayed expansion**: `%ERRORLEVEL%` inside a block is
expanded before `python` runs, so the launcher would return `where`'s exit code and report a failed
CLI as success. `goto` labels instead. There is also a plain `setlocal`, so the `CLI`, `STORE` and
`KANBAN_HOME` a run assigns do not outlive it in the caller's environment: without it, a launcher run
from a shell that stays open leaves a stale `CLI` behind once Orca moves the plugin. It is not
`setlocal EnableDelayedExpansion` — nothing here needs delayed expansion, and it would eat a `!` in
an argument. Observed, the same two-line batch file run as `t.cmd cafe!x!(y)`:

```
setlocal EnableDelayedExpansion   =>  got: cafe(y)          <- !x! became an empty variable
setlocal                          =>  got: cafe!x!(y)
```

A card titled `fix login!` or a path under `C:\Users\me!` would otherwise reach the CLI mangled, and
the shell launcher passes both through untouched.

`python` is tried before `python3` — on Windows `python3` is often the Microsoft Store stub that
opens the Store window — and the error text says `python3`, because that is what the POSIX launcher
requires.

This replaces the hand-written `kanban.cmd` earlier revisions of this repo described, which read
`cli=` back out of the POSIX file with `findstr`. A generated pair cannot drift; nothing wrote the
hand-written one, so the next Orca start that moved the CLI left it pointing at a stale path.

**Observed, real store** — `writeLauncher(store, cli, true)` run against
`C:\Users\zerou\.local\share\agent-kanban` from the patched module, then the file it wrote, run:

```
$ node mkcmd.mjs
POSIX: C:\Users\zerou\.local\share\agent-kanban\bin\kanban
CMD  : C:\Users\zerou\.local\share\agent-kanban\bin\kanban.cmd

PS> & "$store\bin\kanban.cmd" --board Home list
Home
  Home-60  review   omp  [DB-Sync] stop capping the 500 ladder at 300s
  Home-61  review   omp  PowerShell cannot run the kanban launcher
  Home-59  pending  omp  Decide six HARD_STOP blocks vs keep emitting
  …                                                            exit=0, 6 lines
PS> kanban --board Home list                    # through PATHEXT, ~/.local/bin on PATH
                                                 exit=0, the same 6 lines
PS> where.exe kanban
C:\Users\zerou\.local\bin\kanban
C:\Users\zerou\.local\bin\kanban.cmd
PS> & "$store\bin\kanban" list                # the extensionless script itself
InvalidOperation: Cannot run a document in the middle of a pipeline: …\bin\kanban.
```

The last line is fix 11's reason, restated: PowerShell will never run an extensionless `#!/bin/sh`
document, so the satisfiable form of the card's own check is the `.cmd` (or `kanban` through
`PATHEXT`) — both above, both `exit=0`.

**A standalone harness against the same module** (`wcheck3.mjs`, `node` importing the patched
`src/agents.ts`; the suite cannot run these on Windows, see the note under Verification):

```
PASS POSIX launcher written            PASS cmd.exe runs the .cmd, exit 0
PASS .cmd launcher written             PASS cmd.exe passes the argument through
PASS .cmd text is launcherCmdText      PASS cmd.exe sets KANBAN_HOME to the non-default store
PASS .cmd is CRLF on every line        PASS pwsh runs the .cmd, exit 0
PASS pwsh passes the argument through  PASS pwsh runs the forward-slash form
PASS agentLauncher picks the .cmd      PASS agentLauncher keeps the POSIX script elsewhere
PASS the skill text names the .cmd     PASS a missing CLI exits 1, and says so
FAIL cmd.exe runs the forward-slash form (1)
```

The one FAIL is the harness: `cmd.exe /c "<path>.cmd" list` — the path double-quoted inside `/c` —
fails for **both** slash styles, because `/c` strips the outer quotes and leaves a broken command
line. With the bare path it works either way, and nothing the launcher emits depends on that quoting.

`%*` still splits on spaces, as it does for any batch file; a card title with spaces needs quotes at
the call site. Unchanged from the shell launcher's contract, which also requires quoting.

## 12. The guide hands agents a path neither shell runs

`cli/kanban_cli/texts/__init__.py` — fix 11 makes the plugin *write* a launcher both shells can run,
and makes `src/worker.ts` *name* it in the skill text and the prompts. But the CLI prints its own
guide: `kanban prime`, the first thing an agent reads, builds its command line from `agent_cli()` in
the Python package, which knew only the POSIX launcher. On Windows the guide therefore said:

```
guide line 14 :   'C:\Users\zerou\.local\share\agent-kanban\bin\kanban' show <id>, then work it as below.
```

Two problems in one line: the extensionless `#!/bin/sh` script, and `shlex.quote`'s single quotes,
which PowerShell reads as a string, not a command. Pasted as it stands:

```
PS> 'C:\Users\zerou\.local\share\agent-kanban\bin\kanban' --board Home list
Unexpected token 'board' in expression or statement.
The '--' operator works only on variables or on properties.

CMD> 'C:\Users\zerou\.local\share\agent-kanban\bin\kanban' --board Home list
The filename, directory name, or volume label syntax is incorrect.

PS> & 'C:\Users\zerou\.local\share\agent-kanban\bin\kanban' --board Home list
Cannot run a document in the middle of a pipeline.
```

The same text reaches every prompt and every `show` footer, because `board_cli()` appends
`--board <name>` to `agent_cli()`.

**The fix.** `agent_cli()` answers for the platform it runs on. On Windows `windows_cli()` names
`<store>/bin/kanban.cmd` — the file fix 11 writes — through `win_word()`, which turns `\` into `/`
and leaves the path bare while every character in it is ordinary. `& '<path>'` is kept for a path
with a space or a quote in it, the only form PowerShell accepts there; CMD cannot run such a path at
all, and needs no form of it. Until the `.cmd` exists — the window before the plugin's first start
writes the pair — the guide falls back to `python -I "<entry>"`, and puts
`$env:KANBAN_HOME='<store>';` in front of it when the caller chose a store, because the `.cmd` is
what normally carries the store.

**Verified on the host.** The guide's own line, read out of `prime` and then run verbatim:

```
$ python -I <dev>/cli/kanban prime        # line 14
  C:/Users/zerou/.local/share/agent-kanban/bin/kanban.cmd show <id>, then work it as below.

pwsh> C:/Users/zerou/.local/share/agent-kanban/bin/kanban.cmd --board Home list
Home
  Home-62  progress  omp   FavCreators user2 list truncated 113 creators to 50
  Home-63  progress  main  FavCreators shows few users and intermittent DB status
LASTEXITCODE: 0

CMD>  C:/Users/zerou/.local/share/agent-kanban/bin/kanban.cmd --board Home list
Home
  Home-62  progress  omp   FavCreators user2 list truncated 113 creators to 50
  Home-63  progress  main  FavCreators shows few users and intermittent DB status
```

Which form each shell accepts, measured against a real `kanban.cmd` copied to a store whose path has
a space and to one whose path has an apostrophe:

| path | bare, forward slashes | `& '<path>'` |
|---|---|---|
| `C:/Users/zerou/.local/share/…` — both shells | runs | runs in PowerShell; CMD: `& was unexpected at this time.` |
| `C:/Users/zerou/kan ban/bin/kanban.cmd` — pwsh | `The term 'C:/Users/zerou/kan' is not recognized` | runs |
| `C:/Users/zerou/kan ban/bin/kanban.cmd` — CMD | `is not recognized as an internal or external command` | `& was unexpected at this time.` |
| `C:/Users/zerou/it's a store/bin/kanban.cmd` — pwsh | `The string is missing the terminator: '.` | runs |
| `C:/Users/zerou/it's a store/bin/kanban.cmd` — CMD | `is not recognized as an internal or external command` | `& was unexpected at this time.` |

So the plain path — every real store — stays bare, which both shells run, and the call operator
appears only where it is the sole thing that works. Forward slashes matter: a backslash path is one
word to CMD, but some shells read `\` as an escape, and `C:/x/y.cmd` is one word to all three.
`send.ts` already emits the same shape for the same reason, so this is the repo's existing
convention rather than a second one.

POSIX is untouched: the guide's whole 79-line output is byte-identical before and after, because the
Windows branch is behind `WINDOWS = os.name == "nt"` and the launcher, fallback and quoting on POSIX
still go through `shell_word()`.

A new case in `src/cli.test.ts` pins all four answers (bare `.cmd` with forward slashes; POSIX
naming the script and not the `.cmd`; `& '<path>'` with the quote doubled; the `python -I` fallback
with `$env:KANBAN_HOME` in front). It drives the module's `WINDOWS` flag through a `python3 -I -c`
harness, so it asserts both platforms wherever it runs, and it passes on Linux and on the Windows
host.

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

**The plugin's own suite, every tree back to back** (`orca plugin test .`, totals from the
`node:test` summary)

```
pristine 0.14.0                     : 1013 tests, 818 pass, 195 fail
patched, before fix 11              : 1069 tests, 830 pass, 238 fail
patched + the .cmd launcher         : 1089 tests, 855 pass, 234 fail
patched + the harness fix           : 1090 tests, 866 pass, 224 fail
+ fix 12, all twelve via patches    : 1091 tests, 867 pass, 224 fail
+ fix 12, the same on the dev tree  : 1091 tests, 867 pass, 224 fail
```

The last two lines are one tree built two ways — a pristine `e01837d4` with `patch -p1` over
`patches/` (which reproduces `patched/` byte for byte, 11 files of 11) and the dev fork it was cut
from — so the patch set and the tree agree on the suite, not only on the diff. Diffing **failure
names** pristine-vs-all-twelve gives 44 new, all in `src/send.test.ts`: the cases fix 10 registered
and the harness's `python3` stub cannot spawn. Zero new names anywhere else.

Read the patched totals alone and the patch looks like it breaks tests; it does not, and the
per-file counts say where they come from:

- `src/send.test.ts` aborted at **load** in the pristine tree — the module-scope `buildPrompt` throw
  above — so its 44 cases never registered. Fix 10 registers them, and all 44 fail on the suite's own
  stub, which writes an extensionless `python3` that Windows cannot execute (`spawn …\python3
  ENOENT`). On the patched tree all 44 remaining `send.test.ts` failures are that one error.
- `src/agents.test.ts` aborted at **load** too: `testenv.ts` set `HOME` for its sandbox while Windows
  `homedir()` reads `USERPROFILE`, so `sandbox()`'s `assert.equal(homedir(), …)` threw before any
  test registered. Setting `USERPROFILE` beside `HOME` (below) lets the file run. Its cases then
  surfaced twelve failures: two named the launcher fix 11 renamed, and ten asserted a POSIX tree —
  all twelve are fixed in the tests.
- The rest is reach: with the CLI no longer dying at import, files that stopped at their first
  assertion now run the ones behind it — `cli*.test.ts` add ~90 assertion failures,
  `kanban.test.ts` 6→2, `archive.test.ts` 5→0, `frames.test.ts` 1→0, `worker.test.ts` 14→12.

Diffing **failure names** pristine-vs-patched leaves zero new failures outside the `python3`-stub
class, so nothing here is a regression of the patch. The suite cannot go green on Windows without
fixing the harness stub (out of scope for a plugin patch).

**The harness fix** — `src/testenv.ts`, three lines. `apply()` set `HOME` only; Windows `homedir()`
reads `USERPROFILE`, so every sandboxed case read the real profile and `agents.test.ts`'s module-scope
`assert.equal(homedir(), …)` aborted the file. Setting `USERPROFILE` beside `HOME` on `win32` (and
leaving POSIX untouched) is what lets both files run at all — 77 more registered tests, and the
`orcasdk` sandbox now actually isolates.

**The ten `src/agents.test.ts` cases the .cmd launcher surfaced, and what each one was**

None was a product defect; each was an assertion about a POSIX tree:

- **Five compared hand-written `~/…` strings to `shownPath()`'s output.** Correct on Windows is the
  full path: CMD does not expand `~`. Each literal is now `shownPath(join(home, ...))` (a `shownAt()`
  helper beside `skillOf`), so the expectation is `~/…` on POSIX and `C:/…/home/…` on Windows, and
  the POSIX text is unchanged.
- **Two named `bin/kanban` where the worker now names `bin/kanban.cmd`.** `skillOf()` resolved the
  launcher *on disk* before any mount had written one; it now answers for the pair a start writes
  (`.cmd` on Windows), which is what `installAgents()` sees.
- **Three are POSIX-launcher tests** (`sh` scripts, mode `0o755`, `chmod 0o555` → `EACCES`) that
  Windows cannot run or report. They now return early on `win32`, as the `0o022` and `/usr` cases in
  the same file already did; the `.cmd` counterpart above them spawns `cmd.exe /c` for real and
  proves argument passthrough, `KANBAN_HOME` precedence and exit 1 on a missing CLI.
- **One fixture made a directory link before its target existed**, which on Windows is a *file*
  symlink: `statSync` reads through it but `realpathSync` throws `EPERM`, so `skillAt()` saw no copy
  and the case asserted a state the fixture never built. The target folder is now made first. (The
  same case also needed the `~/…` → `shownPath()` change above.)

Verified after the last edit: the ten names gone, zero new failure names, `tsc --noEmit`, `eslint`
and `prettier --check` clean.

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
PowerShell         -> & "$env:USERPROFILE\.local\share\agent-kanban\bin\kanban.cmd" list => rc 0
PowerShell (pipe)  -> & '…\kanban.cmd' list | Select-Object -First 3 => three lines, no error
PowerShell (script)-> & '…\bin\kanban' list  => nothing at all, $LASTEXITCODE empty   (fix 11)
```

Both launchers are written by the plugin at each start from the same CLI path — the POSIX script
execs `python3 -I "<cli>"`, and the `.cmd` beside it runs the same CLI under CMD and PowerShell — so
the two cannot drift. `kanban` on Windows resolves to the `.cmd` (see fix 11).

---

## Files

| file | fix |
|---|---|
| `cli/kanban` | 5 — UTF-8 stdio |
| `cli/kanban_cli/storage.py` | 1, 3, 4 — `fcntl`/`msvcrt`, UTF-8, `os.replace` retry |
| `cli/kanban_cli/images.py` | 2 — `O_*` shims plus a joined-path `open_folder` for the missing `dir_fd` |
| `src/agents.ts` | 6, 11 — skip `0o022` on win32; write and name a `.cmd` launcher there |
| `src/send.ts` | 7, 8, 9 — drive paths in the prompt, CLI discovery, Windows `::` selector |
| `src/worker.ts` | 10, 11 — call site passes the raw CLI path; `agentCli()` names the `.cmd` |
| `src/send.test.ts` | 10 — the `~/` case and the `::C:\…` selectors pinned |
| `src/testenv.ts` | the harness `HOME`: `USERPROFILE` too, which is the one Windows `homedir()` reads |
| `src/agents.test.ts` | the POSIX assumptions: derived `~/` paths, the `.cmd` name, win32 skips, the link fixture |
| `cli/kanban_cli/texts/__init__.py` | 12 — the guide names the `.cmd`, forward-slashed, that both shells run |
| `src/cli.test.ts` | 12 — the Windows `.cmd`, the POSIX script, an awkward path and the `python -I` fallback |

MIT, same as upstream. `patched/` is the whole file, `patches/` is a unified diff against
`e01837d4`.
