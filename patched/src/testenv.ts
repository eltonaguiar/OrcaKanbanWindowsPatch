// Keeps tests away from the user's own files. Importing this module, before anything else in a
// test file, points HOME, the XDG folders and KANBAN_HOME at fresh temporary folders for the whole
// test process and drops KANBAN_FILE, so no test, and no program a test starts, reads or writes
// ~/.local/share/agent-kanban, ~/.claude, ~/.gitconfig or a personal tool config. It also drops the
// variables the CLI reads as the Orca session it runs in (SESSION_ENV), so a test run inside an Orca
// terminal or chat records no session on a card unless the test sets them itself.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SESSION_ENV } from './send'

/** The HOME the test process was started with, kept to check nothing under it is used. */
export const REAL_HOME = process.env.HOME

const fresh = (prefix: string): string => realpathSync(mkdtempSync(join(tmpdir(), prefix)))

export const TEST_HOME = fresh('kanban-test-home-')
export const TEST_STORE = fresh('kanban-test-store-')

function apply(env: Record<string, string | undefined>): void {
  env.HOME = TEST_HOME
  // Windows: os.homedir() reads USERPROFILE and ignores HOME, so without this every test would still
  // read the person's own profile.
  if (process.platform === 'win32') env.USERPROFILE = TEST_HOME
  env.XDG_CONFIG_HOME = join(TEST_HOME, '.config')
  env.XDG_DATA_HOME = join(TEST_HOME, '.local', 'share')
  env.KANBAN_HOME = TEST_STORE
  delete env.KANBAN_FILE
  for (const name of SESSION_ENV) delete env[name]
}

apply(process.env)

/** The environment for a child process: the isolated one, then `extra` on top (a value of
 * undefined removes the variable). */
export function isolatedEnv(
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env }
  apply(env)
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  return env
}

/** A board file in the store and its archive beside it, read as one board: the active file's keys,
 * with `cards` holding its cards and then the archive's, less the archive's copies of active cards
 * (the active file decides, as in the CLI). A board still in the one-file format reads as it is. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the board's JSON, read by tests as they need
export function readBoardFile(file: string): any {
  const data = JSON.parse(readFileSync(file, 'utf8'))
  if (!('format' in data)) return data
  const archived = existsSync(`${file}.archive`)
    ? JSON.parse(readFileSync(`${file}.archive`, 'utf8')).cards
    : []
  const { active, archive: _summary, format: _format, ...rest } = data
  const held = new Set(active.map((c: { id: string }) => c.id))
  return { ...rest, cards: [...active, ...archived.filter((c: { id: string }) => !held.has(c.id))] }
}

/** The text of a board file and of its archive, to tell whether a command changed either. */
export const rawBoardFile = (file: string): string =>
  [file, `${file}.archive`]
    .map((f) => (existsSync(f) ? readFileSync(f, 'utf8') : ''))
    .join('\n---\n')

/** Writes a stand-in `python3` named `name` into `dir` and answers its path. It runs the program it
 * is given, as the real one does, but refuses (prints why, exits 2) unless `-I` is its first
 * argument, so a test that runs the CLI through it proves the CLI runs in isolated mode. */
export function writePython(dir: string, name: string = 'python3'): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(
    file,
    '#!/bin/sh\nif [ "$1" != "-I" ]; then\n  echo "python3 stand-in: the CLI must run in isolated mode (-I first)" >&2\n  exit 2\nfi\nshift\nexec "$@"\n',
  )
  chmodSync(file, 0o755)
  return file
}
