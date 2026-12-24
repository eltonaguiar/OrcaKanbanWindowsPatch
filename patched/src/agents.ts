// How agents find the boards with no setup: a fixed launcher for the kanban CLI in the store
// (`<store>/bin/kanban`), and a user-level skill that sends an agent to `kanban prime`, in Claude
// Code's skills folder (`~/.claude/skills/agent-kanban/SKILL.md`) and in the one most other agents
// read (`~/.agents/skills/agent-kanban/SKILL.md`). The worker writes them when it starts (src/worker.ts).
// Only Node's own modules here, so a script can load this file outside Orca.
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'

/** The launcher: the one path agents and prompts name, whichever folder the plugin is loaded from. */
export const launcherPath = (store: string): string => join(store, 'bin', 'kanban')
/** Its Windows counterpart. CMD and PowerShell cannot run a `#!/bin/sh` script: `& '<store>\bin\kanban'`
 * prints nothing and reports success, and a pipeline or `Start-Process` refuses it outright. */
export const launcherCmdPath = (store: string): string => join(store, 'bin', 'kanban.cmd')

/** A word the shell takes as it is. */
const quoted = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

/** The launcher's text: runs `cli` with every argument, in isolated mode (`-I`) under the
 * `python3` on PATH, or says the CLI is missing, or that there is no `python3`, and exits 1.
 * `store`, for a store other than the default, is the one the CLI reads unless KANBAN_HOME names another. */
export function launcherText(cli: string, store?: string): string {
  const lines = [
    '#!/bin/sh',
    '# The kanban CLI of the Agent Kanban plugin loaded in Orca. Agent Kanban writes this file each time it starts.',
    `cli=${quoted(cli)}`,
    'if [ ! -f "$cli" ]; then',
    `  printf "Agent Kanban's CLI is missing at %s; open Orca to restore it\\n" "$cli" >&2`,
    '  exit 1',
    'fi',
    'if ! command -v python3 >/dev/null 2>&1; then',
    `  printf 'Agent Kanban needs python3 on PATH\\n' >&2`,
    '  exit 1',
    'fi',
  ]
  if (store !== undefined)
    lines.push(`[ -n "$KANBAN_HOME" ] || KANBAN_HOME=${quoted(store)}`, 'export KANBAN_HOME')
  lines.push('exec python3 -I "$cli" "$@"', '')
  return lines.join('\n')
}

/** The `cmd` launcher's text: the counterpart of `launcherText` for CMD and PowerShell. Both are
 * written from the same `cli` at each start, so they cannot point at different copies of the CLI.
 * Windows paths go in as they are: `%CLI%` and `%~dp0` are CMD's own, never a shell's. */
export function launcherCmdText(cli: string, store?: string): string {
  return [
    '@echo off',
    'rem The kanban CLI of the Agent Kanban plugin loaded in Orca, for CMD and PowerShell, which cannot',
    'rem run the `kanban` script beside this file. Agent Kanban writes both at each start. No blocks and',
    'rem no delayed expansion: inside parentheses the %ERRORLEVEL% below would be read before python ran.',
    // A `setlocal`, or the `CLI` and `KANBAN_HOME` a run assigns stay in the caller's environment.
    // Not `EnableDelayedExpansion`: nothing here needs it, and it would eat a `!` in an argument.
    'setlocal',
    `set "CLI=${cli}"`,
    ...(store === undefined
      ? []
      : [`set "STORE=${store}"`, 'if not defined KANBAN_HOME set "KANBAN_HOME=%STORE%"']),
    'if not exist "%CLI%" goto nobin',
    // `python` first: on Windows `python3` is often the Microsoft Store stub, which opens the Store.
    'where python >nul 2>nul',
    'if errorlevel 1 goto trypython3',
    'python -I "%CLI%" %*',
    'exit /b %ERRORLEVEL%',
    ':trypython3',
    'where python3 >nul 2>nul',
    'if errorlevel 1 goto nopython',
    'python3 -I "%CLI%" %*',
    'exit /b %ERRORLEVEL%',
    ':nobin',
    "echo Agent Kanban's CLI is missing at %CLI%; open Orca to restore it 1>&2",
    'exit /b 1',
    ':nopython',
    'echo Agent Kanban needs python3 on PATH 1>&2',
    'exit /b 1',
    '',
  ].join('\r\n')
}

/** The launcher an agent, a prompt or a terminal should run: the `.cmd` on Windows, which CMD and
 * PowerShell execute, and the POSIX script everywhere else. */
export const agentLauncher = (store: string, platform: string = process.platform): string =>
  platform === 'win32' && lstatOrNull(launcherCmdPath(store))?.isFile()
    ? launcherCmdPath(store)
    : launcherPath(store)

const lstatOrNull = (p: string) => {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

/** Writes `text` to `file` by a rename from a new file beside it, so a reader never sees half of it
 * and a symlink at `file` is replaced, never followed. */
function replaceFile(file: string, text: string, mode: number): void {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}`
  writeFileSync(tmp, text, { flag: 'wx', mode })
  try {
    chmodSync(tmp, mode)
    renameSync(tmp, file)
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {}
    throw e
  }
}

/** Writes the launcher for `cli` in `store` (mode 755), every time: a moved or updated plugin
 * points it at its own CLI. `defaultStore`: the store is the CLI's default, so the launcher names none. */
export function writeLauncher(store: string, cli: string, defaultStore: boolean): string {
  const bin = join(store, 'bin')
  const before = lstatOrNull(bin)
  if (before?.isSymbolicLink())
    throw new Error(`${bin} is a symlink: remove it so Agent Kanban can write its launcher`)
  if (before && !before.isDirectory())
    throw new Error(`${bin} is not a folder: remove it so Agent Kanban can write its launcher`)
  mkdirSync(bin, { recursive: true, mode: 0o755 })
  // Another user who can write to the folder could swap the launcher for their own script.
  const st = lstatSync(bin)
  if (!st.isDirectory())
    throw new Error(`${bin} is not a folder: remove it so Agent Kanban can write its launcher`)
  if (typeof process.getuid === 'function' && st.uid !== process.getuid())
    throw new Error(
      `${bin} belongs to another user: Agent Kanban writes its launcher only in a folder of yours`,
    )
  // Windows: Node reports 0o666 for every folder, so the POSIX mode says nothing there; access is
  // ACL-based and this path is already inside the user's own profile.
  if (process.platform !== 'win32' && st.mode & 0o022)
    throw new Error(
      `${bin} can be written by others (mode ${(st.mode & 0o777).toString(8)}): run chmod 755 on it so Agent Kanban can write its launcher`,
    )
  const file = launcherPath(store)
  replaceFile(file, launcherText(cli, defaultStore ? undefined : store), 0o755)
  // Windows: the same launcher for CMD and PowerShell, next to the POSIX one. Written second, so a
  // reader of the pair never finds a `.cmd` whose launcher is not there yet.
  if (process.platform === 'win32')
    replaceFile(
      launcherCmdPath(store),
      launcherCmdText(cli, defaultStore ? undefined : store),
      0o755,
    )
  return file
}

/** The skill's version: an installed copy older than this one is replaced, a newer one kept. */
export const SKILL_VERSION = 4
export const SKILL_NAME = 'agent-kanban'
/** The last line: the version, and a hash of everything above it as the plugin wrote it. */
const MARKER = /\r?\n<!-- agent-kanban-skill (\d+)(?: ([0-9a-f]{16}))? -->\s*$/
/** The text as an editor's save leaves what it says: line ends as LF, no spaces or tabs at the end
 * of a line, one newline at the end. The plugin writes it so, and its hash is of this, so a copy
 * saved with only those changes is not edited. */
const plain = (body: string): string =>
  body
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n*$/, '\n')
const bodyHash = (body: string): string =>
  createHash('sha256').update(plain(body)).digest('hex').slice(0, 16)
export const SKILL_DESCRIPTION =
  'Tracks work on the user\'s Agent Kanban board, which is their to-do and task list: use it only when the user explicitly asks to track work or to add items to their board, to-do list or task list ("track this", "add these to my to-do list", "make cards for ..."), mentions their board, cards or Agent Kanban, names a card id like web-12, or sends a message that starts with "Board card <id>:".'

/** The skill, naming the launcher as `launcher` (its path as an agent types it). */
export function skillText(launcher: string): string {
  const body = [
    '---',
    `name: ${SKILL_NAME}`,
    `description: ${JSON.stringify(SKILL_DESCRIPTION)}`,
    '---',
    '',
    '# Agent Kanban',
    '',
    `Run \`${launcher} prime\` and follow the guide it prints before you add, read or change any card.`,
    '',
    "If that command is not found, or says Agent Kanban's CLI is missing:",
    'Agent Kanban is not available, so tell the user their board cannot be reached here,',
    'and do not create, change or imitate cards or boards in any other way.',
    '',
  ].join('\n')
  return `${body}<!-- agent-kanban-skill ${SKILL_VERSION} ${bodyHash(body)} -->\n`
}

/** A folder agents read the user's own skills from. `create`: Agent Kanban creates its parent when it
 * is missing; otherwise the parent is an agent's own folder, and the skill is written only once that
 * agent has made it. `who`: the agents that read it, as the panel names them. */
export type SkillsDir = { dir: string; create: boolean; who: string }
/** The skills folders under `home`: Claude Code's (`~/.claude/skills`, only once `~/.claude` exists),
 * and the one Codex, Gemini CLI, Copilot CLI, OpenCode, Cursor and most other agents read
 * (`~/.agents/skills`). Agents that read both load one copy; the two files are the same. */
export const skillsDirsOf = (home: string): SkillsDir[] => [
  { dir: join(home, '.claude', 'skills'), create: false, who: 'Claude Code' },
  { dir: join(home, '.agents', 'skills'), create: true, who: 'Codex, Gemini CLI and other agents' },
]
export const skillFolder = (skills: string): string => join(skills, SKILL_NAME)

/** The marker of an installed skill file: its version, and whether the text above the marker is
 * still what the plugin wrote (`edited` when it is not, or when the marker carries no hash); null
 * when the file is not Agent Kanban's. */
const markerOf = (text: string): { version: number; edited: boolean } | null => {
  const m = MARKER.exec(text)
  return m
    ? { version: Number(m[1]), edited: !m[2] || m[2] !== bodyHash(text.slice(0, m.index + 1)) }
    : null
}

/** What is at the skill's path: `ours` (Agent Kanban's skill, at `version`, `edited` since it was
 * written or not), `missing`, or `other` (a symlink, or a file or folder Agent Kanban did not
 * write), which is never written or removed. */
export type SkillState =
  | { kind: 'ours'; version: number; edited: boolean; text: string }
  | { kind: 'missing' }
  | { kind: 'other'; why: string }

export function skillState(skills: string): SkillState {
  const folder = skillFolder(skills)
  const f = lstatOrNull(folder)
  if (!f) return { kind: 'missing' }
  if (f.isSymbolicLink()) return { kind: 'other', why: `${folder} is a symlink` }
  if (!f.isDirectory()) return { kind: 'other', why: `${folder} is not a folder` }
  const file = join(folder, 'SKILL.md')
  const s = lstatOrNull(file)
  if (!s) return { kind: 'missing' }
  if (!s.isFile())
    return { kind: 'other', why: `${file} is ${s.isSymbolicLink() ? 'a symlink' : 'not a file'}` }
  const text = readFileSync(file, 'utf8')
  const marker = markerOf(text)
  return marker === null
    ? { kind: 'other', why: `${file} is not Agent Kanban's skill` }
    : { kind: 'ours', ...marker, text }
}

/** Where agents that read `skills` find Agent Kanban's skill, following every link: the real path
 * of its folder, also for a copy in a folder Agent Kanban does not write; null when they find none.
 * Only reads. */
export function skillAt(skills: string): string | null {
  const folder = skillFolder(skills)
  const file = join(folder, 'SKILL.md')
  try {
    return statSync(file).isFile() && markerOf(readFileSync(file, 'utf8')) !== null
      ? realpathSync(folder)
      : null
  } catch {
    return null
  }
}

/** Whether `p` is `home` or inside it. */
const within = (p: string, home: string): boolean =>
  p === home || p.startsWith(home.endsWith(sep) ? home : home + sep)
const realOrNull = (p: string): string | null => {
  try {
    return realpathSync(p)
  } catch {
    return null
  }
}

const isFolder = (p: string): boolean => {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** Why the skill may not be written under `skills`: its parent (`~/.claude`) is missing and is not
 * one Agent Kanban creates (`no-parent`), it or the skills folder resolves outside `home`, or one of
 * them is there but is not a folder (`not-folder`). A missing parent that `create` allows is made
 * inside `home`. */
export function skillsPlace(
  skills: string,
  home: string = homedir(),
  create: boolean = false,
): 'no-parent' | 'outside-home' | 'not-folder' | null {
  const realHome = realOrNull(home)
  const parent = realOrNull(dirname(skills))
  if (parent === null) {
    if (!create) return 'no-parent'
    // A link that leads nowhere is never followed to make its target.
    if (lstatOrNull(dirname(skills))) return 'outside-home'
    const above = realOrNull(dirname(dirname(skills)))
    return realHome !== null && above !== null && within(above, realHome) ? null : 'outside-home'
  }
  // The skills folder itself, when it exists, may be a link elsewhere too.
  const realSkills = lstatOrNull(skills) ? realOrNull(skills) : join(parent, basename(skills))
  if (
    realHome === null ||
    !within(parent, realHome) ||
    realSkills === null ||
    !within(realSkills, realHome)
  )
    return 'outside-home'
  return isFolder(parent) && (!lstatOrNull(skills) || isFolder(skills)) ? null : 'not-folder'
}

/** Writes the skill when it is missing, or when the installed copy is unedited and older than `text`
 * or the same version with other text (the launcher moved). Nothing is written when the skills
 * folder's parent is missing and `create` does not allow making it, or when it resolves outside
 * `home`; a newer copy, an edited copy, a symlink and a skill Agent Kanban did not write are left
 * alone. */
export function installSkill(
  skills: string,
  text: string,
  home: string = homedir(),
  create: boolean = false,
):
  | 'written'
  | 'current'
  | 'newer'
  | 'edited'
  | 'other'
  | 'no-parent'
  | 'outside-home'
  | 'not-folder' {
  const place = skillsPlace(skills, home, create)
  if (place) return place
  const now = skillState(skills)
  if (now.kind === 'other') return 'other'
  if (now.kind === 'ours') {
    if (now.edited) return 'edited'
    const mine = markerOf(text)?.version ?? SKILL_VERSION
    if (now.version > mine) return 'newer'
    if (now.version === mine && now.text === text) return 'current'
  }
  const folder = skillFolder(skills)
  mkdirSync(folder, { recursive: true })
  // The folder was checked above; a symlink put there since would show here.
  if (!lstatSync(folder).isDirectory()) return 'other'
  replaceFile(join(folder, 'SKILL.md'), text, 0o644)
  return 'written'
}

/** Removes Agent Kanban's skill: its SKILL.md, then its folder when nothing else is in it. Never
 * anything Agent Kanban did not write. */
export function removeSkill(skills: string): 'removed' | 'missing' {
  const now = skillState(skills)
  if (now.kind === 'other') throw new Error(`${now.why}: Agent Kanban leaves it alone`)
  const folder = skillFolder(skills)
  if (now.kind === 'ours') unlinkSync(join(folder, 'SKILL.md'))
  try {
    rmdirSync(folder)
  } catch {}
  return now.kind === 'ours' ? 'removed' : 'missing'
}
