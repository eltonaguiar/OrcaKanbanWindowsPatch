// The plugin's worker: finds the board of the focused workspace (or of the folder a tab is bound
// to), runs the `kanban` CLI for the pages (list, show, and the move, note and close writes),
// sends a card to an agent in Orca (Send to agent) and records that session on the card, reads the
// live state of the sessions on a board's cards, shows and resumes them, and posts `kanban.changed`
// after its own writes.
// Boards live in the CLI's central store; its registry maps each registered folder to its board.
// It runs in Node with the user's access, which the sandboxed pages do not have.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AgentsState,
  ArchiveSummary,
  BoardRef,
  Card,
  CardSize,
  LiveSessions,
  ProjectPhases,
  SendChoice,
  SendTarget,
  Started,
  Status,
  Surface,
  Where,
  WriteResult,
} from './protocol'
import { readImagePart } from './images'
import { mapKanban, type KanbanJson } from './kanban'
import { changedFields, withRev } from './rev'
import { chatListIdOf, fillsOf, listIdOf, liveOf, resumable, type HostAgent } from './live'
import { folderBelow, repoNameFromPath } from './repo'
import {
  agentLauncher,
  installSkill,
  launcherPath,
  removeSkill,
  skillFolder,
  skillAt,
  skillsDirsOf,
  skillsPlace,
  skillState,
  skillText,
  writeLauncher,
  type SkillsDir,
} from './agents'
import {
  buildPrompt,
  chatLaunchArgs,
  cliError,
  DEFAULT_SURFACE,
  FALLBACK_AGENT,
  findOrcaCli,
  parseAgentList,
  parseInstalled,
  parseLaunch,
  parseSurface,
  sessionArgs,
  shownPath,
  tabName,
  tabRenameArgs,
  targetsIn,
  withExtra,
  withoutSession,
  wsLabel,
  type Agent,
  type CliAgent,
  type Link,
  type Ws,
} from './send'

const run = promisify(execFile)
// A GUI-launched Orca hands plugins a thin PATH.
const searchPath = () => `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}`
/** What a failed child process or host call carries beyond an Error. */
type Failure = Error & {
  code?: string
  stderr?: string
  stdout?: string
  killed?: boolean
  signal?: string | null
  timedOut?: boolean
  /** Orca's error code and, for a launch it could not settle, the operation id (`orcaRun`). */
  orcaCode?: string
  /** Orca's own message of its JSON error, when it gave one. */
  orcaReason?: string
  /** The process started and ended by an exit code or a signal; false for a spawn error. */
  exited?: boolean
  /** The launch answered, but not in a way that says whether it started (`parseLaunch`). */
  unknownOutcome?: boolean
  operationId?: string
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const STATUSES: Status[] = ['pending', 'progress', 'review', 'blocked', 'done', 'archived']
/** The CLI's sizes (SIZES in cli/kanban_cli/model.py), smallest first. */
const SIZES: CardSize[] = ['XS', 'S', 'M', 'L', 'XL']
const MAX_TEXT = 4000
/** How much of the archive one `kanban.archive` answer carries, in bytes of its JSON as UTF-8: well
 * under Orca's 1 MiB cap on an answer. */
const ARCHIVE_CHUNK = 512 * 1024
/** The most archived card ids one `kanban.sessions` request names. */
const MAX_IDS = 100_000
const MAX_REV = 64
/** The CLI waits up to 30 s for the board lock; allow for that and its page rebuild. */
export const CLI_TIMEOUT_MS = 45_000
/** After a send, the same target takes no other for `ms`, timed by `now` (tests shorten the one and move the other). */
export const SEND_COOLDOWN = { ms: 5000, now: (): number => Date.now() }
/** How long the Orca CLI may take to list agents, to hand a chat a prompt, to start a new chat and to
 * name a new agent's tab (tests shorten them). A launch waits for the chat session to come up, which
 * takes longer than a send; a rename is a single change to a tab Orca already has. */
export const ORCA_TIMEOUTS = { listMs: 15_000, sendMs: 20_000, launchMs: 45_000, renameMs: 10_000 }
/** The tab renames still running (`nameTab`, which a send's answer does not wait for), so tests can
 * wait for them. */
export const RENAMES = new Set<Promise<void>>()

/** The CLI's central store: $KANBAN_HOME, else ~/.local/share/agent-kanban (cli/kanban `store()`).
 * A relative KANBAN_HOME is refused: the worker and the CLI run in different folders. */
export function defaultStore(env: Record<string, string | undefined> = process.env): string {
  const home = env.KANBAN_HOME
  if (!home) return join(homedir(), '.local', 'share', 'agent-kanban')
  if (!isAbsolute(home)) throw new Error(`KANBAN_HOME must be an absolute path, not ${home}`)
  return home
}

/** The tab placeholder: `<folder>/.agent-kanban/Agent Kanban` (the manifest's customEditors filename),
 * in a folder whose .gitignore keeps it out of git. It holds the root of a board, which binds the
 * tab. The folder is a registered root or a workspace folder below one. */
export const PLACEHOLDER_DIR = '.agent-kanban'
export const PLACEHOLDER = 'Agent Kanban'
export const placeholderText = (root: string): string =>
  `${JSON.stringify({ root, about: "Opens the Agent Kanban tab on this folder's board." }, null, 2)}\n`

/** A board the worker resolved: a registered folder's board in the store. */
export type Resolved = { file: string; root: string; name: string }

const trimSlash = (p: string) => p.replace(/\/+$/, '') || '/'
/** The path with symlinks resolved, as the CLI registers it; the path itself when it does not exist. */
const real = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return trimSlash(p)
  }
}

/** The registry (registered folder -> board name), only well-formed entries. */
export function readRegistry(store: string): Record<string, string> {
  try {
    const data = JSON.parse(readFileSync(join(store, 'registry.json'), 'utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
    return Object.fromEntries(
      Object.entries(data).filter(
        (e): e is [string, string] =>
          typeof e[1] === 'string' && ID.test(e[1]) && e[1] !== 'registry',
      ),
    )
  } catch {
    return {}
  }
}

/** A registered folder's board. */
const kanbanBoard = (store: string, root: string, name: string): Resolved => ({
  file: join(store, `${name}.json`),
  root,
  name,
})
/** The board of a workspace folder: the board of the nearest registered folder at or above it, else
 * none. */
export function boardOf(store: string, dir: string): Resolved | null {
  const registry = readRegistry(store)
  const root = real(dir)
  if (registry[root]) return kanbanBoard(store, root, registry[root])
  let d = root
  while (true) {
    const up = dirname(d)
    if (up === d) return null
    d = up
    if (registry[d]) return kanbanBoard(store, d, registry[d])
  }
}

const ref = (b: Resolved): BoardRef => ({ file: b.file, name: b.name, root: b.root })

/** The kanban CLI bundled in the plugin folder (cli/kanban), found from this file's own location. It
 * is never looked up on the PATH or taken from a setting or a page, which the pages could change. */
export function findCli(): string {
  return fileURLToPath(new URL('../cli/kanban', import.meta.url))
}

/** A workspace on this machine: `hostId` is `local`, or null for a folder Orca records no host for.
 * Boards are local files, so a remote workspace has none here. */
const isLocal = (w: { hostId: string | null }) => w.hostId === null || w.hostId === 'local'

/** `cli` is for tests only: Orca calls activate(orca), so the bundled CLI is what runs. */
/** Writes `<folder>/.agent-kanban/Agent Kanban` naming the board root `root` when it is missing or
 * names another root, and the folder's .gitignore (`*`) when missing; answers the placeholder's path. */
export function writePlaceholder(folder: string, root: string): string {
  // No write follows a symlink: the folder must be a real one, the .gitignore is created only when
  // nothing has its name (O_EXCL), and the placeholder replaces whatever has its name by a rename.
  const dir = join(folder, PLACEHOLDER_DIR)
  if (lstatOrNull(dir)?.isSymbolicLink())
    throw new Error(`${dir} is a symlink: remove it and try again`)
  mkdirSync(dir, { recursive: true })
  try {
    writeFileSync(join(dir, '.gitignore'), '*\n', { flag: 'wx' })
  } catch (raw) {
    const e = raw as Failure
    if (e?.code !== 'EEXIST') throw e
  }
  const file = join(dir, PLACEHOLDER)
  let named: unknown = null
  if (lstatOrNull(file)?.isFile()) {
    try {
      named = JSON.parse(readFileSync(file, 'utf8'))?.root
    } catch {}
  }
  if (named !== root) {
    const tmp = join(dir, `.placeholder.${process.pid}.${randomBytes(6).toString('hex')}`)
    writeFileSync(tmp, placeholderText(root), { flag: 'wx' })
    renameSync(tmp, file)
  }
  return file
}
const lstatOrNull = (p: string) => {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

/** Storage key of the person's choice about the agent skill: `on` or `off` (a stored `removed`, from
 * older installs, counts as `off`); absent while they have not been asked. */
export const AGENTS_KEY = 'agents.skill'
/** Storage key of what a new agent starts as, `chat` or `terminal` (absent or unknown: `chat`). */
export const SURFACE_KEY = 'send.surface'
/** Storage key of the agent the last new agent was, by Orca's id; the next preview picks it first. */
export const AGENT_KEY = 'send.agent'
/** The one Orca variable the CLI keeps: it selects this Orca's profile, and with it the local server. */
const ORCA_ENV_KEPT = 'ORCA_USER_DATA_PATH'

/** `cli`, `store`, `orcaCli`, `skillsHome` and `python` are for tests only: Orca calls
 * activate(orca), so the bundled CLI, the user's store, Orca's own CLI (found where Orca installs
 * it, `findOrcaCli`), the skills folders of the home folder (`~/.claude/skills`, `~/.agents/skills`)
 * and the `python3` on PATH are what run. A test that names a store and no skills home installs no
 * skill. */
export default function activate(
  orca: OrcaWorkerApi,
  cli: string = findCli(),
  storeDir?: string,
  orcaCli?: string | null,
  skillsHome?: string | null,
  python: string = 'python3',
): void {
  /** Read on each use, so a bad KANBAN_HOME fails the request that needs it, with its message. */
  const home = (): string => storeDir ?? defaultStore()
  const skillsAt = skillsHome !== undefined ? skillsHome : storeDir === undefined ? homedir() : null
  const places = skillsAt ? skillsDirsOf(skillsAt) : null

  // Agents find the boards through files this worker keeps: the launcher, rewritten on every start
  // so it runs this copy of the CLI, and the skill that sends them to `kanban prime`, one copy in
  // each skills folder, written and refreshed only while the person's stored choice is `on`. Each
  // folder is handled on its own: one where something stands in the way is left alone, and the
  // other still gets the skill.
  /** The CLI as agents call it: the launcher once it is written, else this plugin's own copy. On
   * Windows that is the `.cmd` one: a `#!/bin/sh` script cannot be run by CMD or PowerShell. */
  const agentCli = (): string => {
    const launcher = agentLauncher(home())
    return lstatOrNull(launcher)?.isFile() ? launcher : cli
  }
  /** Why the last write of the skill failed, by skills folder, until a write there succeeds or the
   * skill is turned off. */
  const unwritten = new Map<string, string>()
  /** Writes or refreshes the skill in each folder that can take it. A failure in one leaves the
   * others written; the first is returned. */
  function installAgents(): unknown {
    const text = skillText(shownPath(agentCli()))
    let failed: unknown = null
    for (const p of usable())
      try {
        orca.log(
          `agent skill in ${shownPath(p.dir)}: ${installSkill(p.dir, text, skillsAt!, p.create)}`,
        )
        unwritten.delete(p.dir)
      } catch (e) {
        orca.log(`agent skill in ${shownPath(p.dir)}: ${(e as Error)?.message ?? e}`)
        const code = (e as NodeJS.ErrnoException)?.code
        unwritten.set(p.dir, `${shownPath(p.dir)} could not be written${code ? ` (${code})` : ''}`)
        failed ??= e
      }
    return failed
  }
  async function startAgents(): Promise<void> {
    try {
      const store = home()
      writeLauncher(store, cli, store === defaultStore({}))
    } catch (raw) {
      const e = raw as Failure
      orca.log(`launcher: ${e.message}`)
    }
    if (!places) return
    try {
      if ((await orca.storage.get(AGENTS_KEY)) !== 'on') return
      for (const f of folders())
        if (f.problem) orca.log(`agent skill in ${shownPath(f.p.dir)}: left alone: ${f.problem}`)
      installAgents()
    } catch (raw) {
      const e = raw as Failure
      orca.log(`agent skill: ${e.message}`)
    }
  }
  const agentsReady = startAgents()
  /** What stands in the way of the skill in folder `p`, as the panel says it; null for nothing. A
   * folder whose agent has not made its parent (`~/.claude`) is skipped: `skip`. */
  function problemAt(p: SkillsDir): string | null | 'skip' {
    const place = skillsPlace(p.dir, skillsAt!, p.create)
    if (place === 'no-parent') return 'skip'
    if (place === 'outside-home') return `${shownPath(p.dir)} is outside your home folder`
    if (place === 'not-folder') return `${shownPath(p.dir)} or the folder above it is not a folder`
    const now = skillState(p.dir)
    // Its reason starts with the path, which shows with the home folder as `~`.
    return now.kind === 'other' ? shownPath(now.why) : null
  }
  /** A skills folder, with what stands in the way in it (null for nothing) and, when something does
   * and agents still find Agent Kanban's skill there, the line that says so (`stranded`): Agent
   * Kanban neither updates nor removes that copy. */
  type Folder = { p: SkillsDir; problem: string | null; stranded: string | null }
  /** The skills folders, leaving out those whose agent has not made their parent, and those whose
   * skill path links to the copy of a folder that takes the skill: their agents read that copy. */
  function folders(): Folder[] {
    const all = (places ?? []).flatMap((p) => {
      const problem = problemAt(p)
      return problem === 'skip' ? [] : [{ p, problem, at: skillAt(p.dir) }]
    })
    const kept = new Set(all.flatMap((f) => (!f.problem && f.at ? [f.at] : [])))
    return all.flatMap(({ p, problem, at }) => {
      if (problem && at && kept.has(at)) return []
      const stranded =
        problem && at
          ? `The skill in ${shownPath(skillFolder(p.dir))} is still read by ${p.who}, but Agent Kanban cannot update or remove it: ${problem}. Delete that folder to remove it.`
          : null
      return [{ p, problem, stranded }]
    })
  }
  const notWritten = (f: { p: SkillsDir; problem: string | null }) =>
    `Not written for ${f.p.who}: ${f.problem}`
  /** The skills folders the skill can go in. */
  function usable(): SkillsDir[] {
    return folders().flatMap((f) => (f.problem ? [] : [f.p]))
  }
  /** Whether agents know about the boards: Agent Kanban's skill is in a folder that can take it (a
   * stored `on` writes it to each on every start). `problem` when no folder can take it; `gap`
   * names the agents of a folder left out while another takes it, or whose last write failed;
   * `stranded` names each copy agents still read in a folder Agent Kanban leaves alone, in place of
   * that folder's `gap`; `edited` names the folders of edited copies, which the panel asks about
   * before turning off. */
  async function agents(): Promise<AgentsState> {
    await agentsReady
    const choice = await orca.storage.get(AGENTS_KEY)
    const asked = choice === 'on' || choice === 'off' || choice === 'removed'
    const all = folders()
    const ok = all.filter((f) => !f.problem)
    const states = ok.map((f) => ({ dir: f.p.dir, now: skillState(f.p.dir) }))
    const on = states.some((s) => s.now.kind === 'ours')
    const stranded = all.flatMap((f) => (f.stranded ? [f.stranded] : []))
    const kept = stranded.length ? { stranded } : {}
    const blocked = all.find((f) => f.problem && !f.stranded)
    if (!ok.length)
      return {
        on,
        problem: (blocked ?? all[0])?.problem ?? 'no skills folder',
        asked,
        // The panel shows a stranded copy in place of the problem, so a folder without one gets its line.
        ...(blocked && stranded.length ? { gap: notWritten(blocked) } : {}),
        ...kept,
      }
    const failed = on ? ok.find((f) => unwritten.has(f.p.dir)) : undefined
    const left =
      blocked ?? (failed && { p: failed.p, problem: unwritten.get(failed.p.dir) ?? null })
    const edited = states.flatMap((s) =>
      s.now.kind === 'ours' && s.now.edited ? [shownPath(s.dir)] : [],
    )
    return {
      on,
      problem: null,
      asked,
      ...(left ? { gap: notWritten(left) } : {}),
      ...(edited.length ? { edited } : {}),
      ...kept,
    }
  }
  /** Every board this worker has resolved, by file; a write may target only one of these. */
  const known = new Map<string, Resolved>()
  const remember = (b: Resolved | null) => {
    if (b) known.set(b.file, b)
    return b
  }

  /** The focused workspace, as `workspace.list` names it (it holds the path), with the name of its
   * repo when it is on this machine: the folder name of its Orca project's path (`project.list`, by
   * the row's `projectId`), else the workspace folder's own name. */
  async function focusedEntry(): Promise<{
    id: string
    workspace: NonNullable<Where['workspace']>
  } | null> {
    const ctx = await orca.host.call('workspace.readContext')
    if (!ctx?.workspaceId) return null
    const { workspaces } = await orca.host.call('workspace.list')
    const w = workspaces.find((x) => x.id === ctx.workspaceId)
    if (!w) return null
    const local = isLocal(w)
    let repo: string | null = null
    if (local) {
      repo = basename(w.path)
      if (w.projectId) {
        try {
          const { projects } = await orca.host.call('project.list')
          const p = projects.find((x) => x.id === w.projectId)
          repo = (p && repoNameFromPath(p.path)) || repo
        } catch (e) {
          orca.log(`project.list: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
    }
    return {
      id: w.id,
      workspace: {
        name: w.name || ctx.displayName,
        root: w.path,
        local,
        repo,
      },
    }
  }
  const focused = async () => (await focusedEntry())?.workspace ?? null

  /** The focused workspace's board, when that workspace is on this machine. */
  async function focusedBoard(): Promise<{
    board: Resolved | null
    workspace: Where['workspace']
  }> {
    return boardOfWorkspace(await focused())
  }
  function boardOfWorkspace(workspace: Where['workspace']): {
    board: Resolved | null
    workspace: Where['workspace']
  } {
    const board = remember(workspace?.local ? boardOf(home(), workspace.root) : null)
    // The folder below the board's root, which may name a project (ui/model.ts projectForWorkspace).
    return {
      board,
      workspace:
        workspace && board
          ? { ...workspace, folder: folderBelow(board.root, workspace.root) }
          : workspace,
    }
  }

  /** The board of a folder a tab names (its placeholder's root): only a registered folder. Any other
   * path is refused. */
  function boundBoard(root: unknown): Resolved {
    if (typeof root !== 'string' || !isAbsolute(root) || root.length > 4096)
      throw new Error('This tab names no folder: open it again with Agent Kanban: Open')
    const r = real(root)
    const name = readRegistry(home())[r]
    if (name) return remember(kanbanBoard(home(), r, name))!
    throw new Error(`No board is registered for ${root}: run kanban init there`)
  }

  /** The board to show: the one a tab is bound to (`root`), else the focused workspace's. */
  async function where(root?: unknown): Promise<Where> {
    if (root !== undefined && root !== null) {
      const b = boundBoard(root)
      return { board: ref(b), workspace: { name: b.name, root: b.root, local: true, repo: null } }
    }
    const f = await focusedBoard()
    return { board: f.board ? ref(f.board) : null, workspace: f.workspace }
  }
  const resolvedOf = (w: Where): Resolved | null =>
    w.board ? (known.get(w.board.file) ?? null) : null

  /** A board file from a page, accepted only when this worker resolved it itself. */
  function trusted(file: unknown): Resolved {
    const b = typeof file === 'string' ? known.get(file) : undefined
    if (!b) throw new Error('Unknown board: reload the board and try again')
    return b
  }

  // Always an argument array, never a shell string; the board is named per call. No Orca session
  // variable reaches the CLI, so it never records the worker's own write as a session's.
  async function boardRaw(file: string | null, args: string[]): Promise<string> {
    const env = withoutSession({ ...process.env, PATH: searchPath() })
    if (file) env.KANBAN_FILE = file
    else delete env.KANBAN_FILE
    env.KANBAN_HOME = home()
    try {
      return (
        await run(python, ['-I', cli, ...args], {
          env,
          maxBuffer: 64 << 20,
          timeout: CLI_TIMEOUT_MS,
        })
      ).stdout
    } catch (raw) {
      const e = raw as Failure
      // A spawn error, not an exit code: the interpreter is not on PATH.
      if (e.code === 'ENOENT') throw new Error('Agent Kanban needs python3 on PATH', { cause: raw })
      throw new Error((e.stderr || e.message).trim(), { cause: raw })
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the board's JSON, read by its callers as the types they expect
  async function board(file: string, args: string[]): Promise<any> {
    return JSON.parse(await boardRaw(file, args))
  }

  type Listed = {
    updated: string
    cards: Card[]
    projects?: Record<string, ProjectPhases>
    sizes?: true
    archive: Omit<ArchiveSummary, 'stamp'>
  }
  /** What a file looked like at a read: the cache key. The file's nanosecond mtime, so a change is
   * never mistaken for the read already held. A missing file is its own stamp. */
  const stampOfFile = (file: string): string => {
    try {
      return String(statSync(file, { bigint: true }).mtimeNs)
    } catch {
      return '-'
    }
  }
  /** The store's settings (cli/kanban_cli/storage.py settings_path): whether sizes are on. */
  const settingsFile = (): string | null => {
    try {
      return join(home(), '.settings.json')
    } catch {
      return null
    }
  }
  /** A board's list also carries the store's settings: a change to either is a new read. */
  const stampOf = (b: Resolved): string => {
    const settings = settingsFile()
    return `${stampOfFile(b.file)}:${settings ? stampOfFile(settings) : '-'}`
  }
  /** The board's archive file (done and archived cards), beside its board file. */
  const archiveFile = (b: Resolved): string => `${b.file}.archive`
  /** One read per board file and stamp: concurrent and back-to-back lists (the panel and the tab, a
   * write's follow-up) share its promise. A failed read is not kept. */
  const reads = new Map<string, { stamp: string; read: Promise<Listed> }>()
  async function readBoard(b: Resolved): Promise<Listed> {
    if (!existsSync(b.file))
      throw new Error(`Board ${b.name} for ${b.root} is missing; run kanban init there`)
    return mapKanban((await board(b.file, ['list', '--json'])) as KanbanJson)
  }
  /** The active cards of a board, and what it keeps about its archive. */
  function listOf(b: Resolved): Promise<Listed> {
    const stamp = stampOf(b)
    const held = reads.get(b.file)
    if (held && held.stamp === stamp) return held.read
    const read = readBoard(b)
    const entry = { stamp, read }
    reads.set(b.file, entry)
    read.catch(() => {
      if (reads.get(b.file) === entry) reads.delete(b.file)
    })
    return read
  }
  /** The done and archived cards of a board, one read per archive file and stamp, like listOf. */
  const archiveReads = new Map<string, { stamp: string; read: Promise<Card[]> }>()
  function archiveOf(b: Resolved): { stamp: string; read: Promise<Card[]> } {
    const stamp = stampOfFile(archiveFile(b))
    const held = archiveReads.get(b.file)
    if (held && held.stamp === stamp) return held
    const read = (async () => {
      if (!existsSync(b.file))
        throw new Error(`Board ${b.name} for ${b.root} is missing; run kanban init there`)
      const json = (await board(b.file, ['list', '--json', '-a'])) as KanbanJson
      return mapKanban(json).cards.filter((c) => c.status === 'done' || c.status === 'archived')
    })()
    const entry = { stamp, read }
    archiveReads.set(b.file, entry)
    read.catch(() => {
      if (archiveReads.get(b.file) === entry) archiveReads.delete(b.file)
    })
    return entry
  }
  async function showOf(b: Resolved, id: string): Promise<Card> {
    return withRev((await board(b.file, ['show', id, '--json'])) as Card)
  }

  const msOf = (file: string | null): number =>
    file && existsSync(file) ? Math.floor(statSync(file).mtimeMs) : 0
  /** What the pages compare to tell a change: the newer of the board file and the store's settings,
   * so turning sizes on or off reaches them like a write. */
  const mtimeOf = (b: Resolved | null): number => {
    if (!b) return 0
    const m = msOf(b.file)
    return m ? Math.max(m, msOf(settingsFile())) : 0
  }

  const rootOf = (input: unknown): unknown =>
    input && typeof input === 'object' ? (input as { root?: unknown }).root : undefined

  orca.panels.handle('kanban.where', async (input) => {
    return where(rootOf(input))
  })

  orca.panels.handle('kanban.list', async (input) => {
    const root = rootOf(input)
    const w = await where(root)
    const b = resolvedOf(w)
    if (!b)
      return {
        updated: '',
        cards: [],
        archive: { counts: [], repos: {}, stamp: '-' },
        mtime: 0,
        board: null,
        workspace: w.workspace,
        statuses: [],
      }
    const m = mtimeOf(b)
    const stamp = stampOfFile(archiveFile(b))
    const out = await listOf(b)
    // The list carries no long text (Orca caps an answer at 1 MiB); kanban.show answers the full card.
    const cards = out.cards.map((c) => {
      const { description: _description, ...rest } = c
      return { ...rest, check: null }
    })
    return {
      ...out,
      cards,
      archive: { ...out.archive, stamp },
      mtime: m,
      board: w.board,
      workspace: w.workspace,
      statuses: STATUSES,
    }
  })

  // The archive in chunks: each card without its long text and with only its newest note (the
  // order of the done lists), as many as fit well under Orca's 1 MiB answer.
  orca.panels.handle('kanban.archive', async ({ board: b, offset }) => {
    const board = trusted(b)
    if (!Number.isInteger(offset) || offset < 0) throw new Error('Invalid offset')
    const { stamp, read } = archiveOf(board)
    const all = await read
    const cards: Card[] = []
    let size = 0
    let i = offset
    for (; i < all.length; i++) {
      const { description: _description, ...rest } = all[i]
      const slim = { ...rest, check: null, notes: rest.notes.slice(-1) }
      size += Buffer.byteLength(JSON.stringify(slim))
      if (cards.length && size > ARCHIVE_CHUNK) break
      cards.push(slim)
    }
    return { stamp, cards, total: all.length, next: i < all.length ? i : null }
  })

  orca.panels.handle('kanban.show', async ({ id, board: b }) => {
    if (!ID.test(id)) throw new Error(`Invalid card id: ${id}`)
    const board = b === undefined ? (await focusedBoard()).board : trusted(b)
    if (!board) throw new Error('This workspace has no board')
    return { card: await showOf(board, id) }
  })

  orca.panels.handle('kanban.image', ({ path, part }) => readImagePart(home(), path, part))

  // The only writes: move, size, note and close. Each names the board it targets, which must be one
  // this worker resolved; checks the card against what the CLI lists there now, runs the CLI with an
  // argument array, then tells every open surface to reload.
  async function write(
    b: unknown,
    id: string,
    kind: 'move' | 'note' | 'close' | 'size',
    value: string,
    rev?: string,
  ): Promise<WriteResult> {
    const board = trusted(b)
    const file = board.file
    if (typeof id !== 'string' || !ID.test(id)) throw new Error(`Invalid card id: ${id}`)
    const listed = await listOf(board)
    // A done or archived card is not listed: it is read on its own, from the archive.
    const current =
      listed.cards.find((c) => c.id === id) ??
      (await showOf(board, id).catch(() => {
        throw new Error(`No card ${id}`)
      }))
    // A close of a card already Done writes nothing. With this close's verdict (trimmed; a blank close
    // matches a card without one) it is this close's own earlier attempt, whose answer was lost: the
    // answer is the card, as after a close. Otherwise it was closed elsewhere, and the close is refused.
    if (kind === 'close' && current.status === 'done')
      return (current.verdict ?? '').trim() === value.trim()
        ? { card: current, mtime: null }
        : { card: current, mtime: null, closedElsewhere: true }
    // A close that names the revision it reviewed is refused, writing nothing, when the card has changed.
    if (kind === 'close' && rev !== undefined && rev !== current.rev)
      return { card: current, mtime: null, changed: changedFields(rev, current) }
    // A blank verdict closes without text.
    if (kind === 'close' && !value.trim()) await boardRaw(file, ['close', id])
    else if (kind === 'size') await boardRaw(file, ['set', id, 'size', value])
    // A note or verdict goes after --, so one that reads as an option (-h, --help, --board) is saved as typed.
    else await boardRaw(file, kind === 'move' ? [kind, id, value] : [kind, id, '--', value])
    // The write has happened. Whatever fails from here on must not read as a failed write, or a retry
    // would append the note twice; the panels reload on their own from the event or their next poll.
    try {
      const m = mtimeOf(board)
      orca.panels.post('kanban.changed', { mtime: m, board: file })
      return { card: await showOf(board, id), mtime: m }
    } catch (raw) {
      const e = raw as Failure
      orca.log(`write done, follow-up failed: ${e.message}`)
      return { card: null, mtime: null }
    }
  }
  const text = (value: unknown, what: string, optional = false) => {
    if (typeof value !== 'string' || (!optional && !value.trim()))
      throw new Error(`${what} cannot be empty`)
    if (value.length > MAX_TEXT) throw new Error(`${what} is longer than ${MAX_TEXT} characters`)
    return value
  }

  orca.panels.handle('kanban.move', ({ id, status, board: b }) => {
    if (!STATUSES.includes(status)) throw new Error(`Status must be one of ${STATUSES.join(', ')}`)
    return write(b, id, 'move', status)
  })
  orca.panels.handle('kanban.setSize', ({ id, size, board: b }) => {
    if (size !== '' && !SIZES.includes(size))
      throw new Error(`Size must be one of ${SIZES.join(', ')}, or empty to clear it`)
    return write(b, id, 'size', size)
  })
  orca.panels.handle('kanban.note', ({ id, text: t, board: b }) =>
    write(b, id, 'note', text(t, 'Note')),
  )
  orca.panels.handle('kanban.close', ({ id, verdict, board: b, rev }) => {
    if (rev !== undefined && (typeof rev !== 'string' || rev.length > MAX_REV))
      throw new Error('Invalid revision')
    return write(b, id, 'close', text(verdict, 'Verdict', true), rev)
  })

  // The panel's poll: the board is resolved each time, then its file is checked.
  orca.panels.handle('kanban.mtime', async (input) => {
    const b = resolvedOf(await where(rootOf(input)))
    return { mtime: mtimeOf(b), board: b?.file ?? null }
  })

  // Agent Kanban: Open. Opens the board in a tab on the placeholder in the focused workspace's own
  // folder. With no board at or above the workspace nothing is created: boards are made by agents
  // (`kanban init`). The placeholder (and its folder's .gitignore) is written when it is missing or
  // names another board root, so the tab always opens inside the focused workspace, whether its folder
  // is the board's root or below it.
  async function openTab() {
    const focus = await focusedEntry()
    if (!focus) throw new Error('No workspace is focused')
    if (!focus.workspace.local)
      throw new Error('Boards are local only: this workspace is on another host')
    const b = boardOfWorkspace(focus.workspace).board
    if (!b)
      throw new Error(`${focus.workspace.name} has no board yet: ask an agent to track work there`)
    writePlaceholder(real(focus.workspace.root), b.root)
    await orca.host.call('editor.open', {
      workspaceId: focus.id,
      path: `${PLACEHOLDER_DIR}/${PLACEHOLDER}`,
    })
    return { opened: true as const, workspaceId: focus.id }
  }
  // Requests run one after another, each resolving the focused workspace when its turn comes, so a
  // request after focus moved opens its own workspace's board.
  let opening: Promise<unknown> = Promise.resolve()
  orca.panels.handle('kanban.openTab', () => {
    const run = opening.then(openTab, openTab)
    opening = run.catch(() => undefined)
    return run
  })

  // Send to agent. The page names a card, a board this worker resolved and a target; the worker reads
  // the card itself, builds the prompt, and sends only to a target in the focused workspace that Orca
  // lists now: a chat there (agent:read lists it, agent:launch allows prompting it) or a new agent there
  // (agent:launch). Terminal agents already running are never typed into: they only decide whether the
  // picker shows its note, read for the preview only.
  // A new agent starts as the page's surface (the Chat | CLI switch it showed, remembered in storage
  // for the next preview). CLI is the host's agent.launch, which answers the terminal for Show. Chat
  // is Orca's CLI (`orca agent launch --surface chat`, the host API has no chat launch): its answer
  // says what started, and a fallback to a terminal still counts as sent.
  const granted = (...kinds: string[]) => kinds.every((k) => orca.grantedCapabilities.includes(k))
  /** Terminals this worker sent a card to: the only ones kanban.showAgent focuses. */
  const sentTo = new Set<string>()
  /** Per target (its key: a chat, or a workspace for a new agent), when it takes a send again:
   * Infinity while one is in flight, then the end of its cooldown. */
  const busyUntil = new Map<string, number>()

  // Orca chats have no host API call that takes a prompt, so they are reached through Orca's CLI:
  // `orca agent list --json` lists them, `orca agent send` hands one the prompt (queued behind a
  // working chat's turn). Always an argument array, on this machine's Orca: a paired server named
  // in the environment is left out.
  const orcaBin = (): string | null => (orcaCli === undefined ? findOrcaCli() : orcaCli)
  // Said once at startup: Send to agent reaches a chat only through this binary, and "not found" in
  // every log line is otherwise indistinguishable from a binary that is there but refuses.
  {
    const bin = orcaBin()
    orca.log(
      bin
        ? `orca CLI: ${shownPath(bin)}`
        : `orca CLI: not found (exec ${process.execPath}; PATH ${process.env.Path ?? process.env.PATH ?? '(unset)'})`,
    )
  }
  async function orcaRun(args: string[], timeout: number): Promise<string> {
    const bin = orcaBin()
    if (!bin)
      throw new Error("Orca's command-line tool was not found, so its chats cannot be reached")
    const env: Record<string, string | undefined> = { ...process.env, PATH: searchPath() }
    // Orca's CLI reads its routing and the calling agent's identity from the environment: another
    // server (ORCA_ENVIRONMENT, ORCA_PAIRING_CODE, ORCA_REMOTE_PAIRING), a calling session or terminal
    // (ORCA_AGENT_SESSION_*, ORCA_TERMINAL_HANDLE), and a shared tool process that trades a token for
    // an identity and routing (ORCA_SHARED_TOOL_PROCESS_PROVIDER, ANTIGRAVITY_CONVERSATION_ID,
    // HERMES_SESSION_*). A launch from the plugin never goes to a paired server and is never
    // attributed to a session, so every such variable goes except the one that picks this Orca's
    // profile: ORCA_USER_DATA_PATH (the CLI's `getDefaultUserDataPath`).
    for (const name of Object.keys(env))
      if (/^(ORCA_|ANTIGRAVITY_|HERMES_SESSION_)/.test(name) && name !== ORCA_ENV_KEPT)
        delete env[name]
    try {
      return (await run(bin, args, { env, timeout, maxBuffer: 16 << 20 })).stdout
    } catch (raw) {
      const e = raw as Failure
      let why: string | null = null
      let orcaCode: string | undefined
      let operationId: string | undefined
      let reason: string | undefined
      try {
        const answer = JSON.parse(String(e.stdout))
        why = cliError(answer)
        reason = why ?? undefined
        if (typeof answer?.error?.code === 'string') orcaCode = answer.error.code
        if (typeof answer?.error?.data?.operationId === 'string')
          operationId = answer.error.data.operationId
      } catch {}
      why ??=
        String(e.stderr || '').trim() ||
        (e.killed ? `no answer in ${Math.round(timeout / 1000)} s` : e.message)
      // Killed on the timeout: the command may have done its work before it was stopped.
      throw Object.assign(new Error(`orca ${args.slice(0, 2).join(' ')} failed: ${why}`), {
        timedOut: !!e.killed,
        // The process ran and ended by an exit code or a signal (not a spawn error such as ENOENT).
        exited: typeof e.code === 'number' || !!e.signal,
        orcaCode,
        operationId,
        orcaReason: reason,
      })
    }
  }
  // A storage read that fails reads as chat: the preview does not depend on it.
  const surfaceNow = async (): Promise<Surface> => {
    try {
      return parseSurface(await orca.storage.get(SURFACE_KEY)) ?? DEFAULT_SURFACE
    } catch (e) {
      orca.log(`surface: could not read the remembered pick: ${(e as Error)?.message ?? e}`)
      return DEFAULT_SURFACE
    }
  }
  /** The agent the last new agent was; null when none is stored or the read fails. */
  const agentNow = async (): Promise<string | null> => {
    try {
      const v = await orca.storage.get(AGENT_KEY)
      return typeof v === 'string' && v ? v : null
    } catch (e) {
      orca.log(`agent: could not read the remembered pick: ${(e as Error)?.message ?? e}`)
      return null
    }
  }
  const chatsNow = async (): Promise<CliAgent[]> =>
    parseAgentList(await orcaRun(['agent', 'list', '--json'], ORCA_TIMEOUTS.listMs))
  /** The agents a new agent can be, as `orca agent installed` lists them; Claude alone when Orca's
   * CLI is missing, its answer cannot be read or it lists none (Orca started without the agents on
   * its PATH), as the host's agent.launch still starts it in the person's shell. */
  async function installedNow(): Promise<Agent[]> {
    if (!orcaBin()) return [FALLBACK_AGENT]
    try {
      const agents = parseInstalled(
        await orcaRun(['agent', 'installed', '--json'], ORCA_TIMEOUTS.listMs),
      )
      return agents.length ? agents : [FALLBACK_AGENT]
    } catch (raw) {
      orca.log(`installed agents: ${(raw as Failure)?.message ?? raw}`)
      return [FALLBACK_AGENT]
    }
  }

  async function sendable(id: unknown, b: unknown): Promise<{ card: Card; prompt: string }> {
    const board = trusted(b)
    if (typeof id !== 'string' || !ID.test(id)) throw new Error(`Invalid card id: ${id}`)
    const card = await showOf(board, id)
    if (card.id !== id) throw new Error(`No card ${id}`)
    // A store other than the CLI's default goes into the prompt, so the agent reads the same board.
    const store = home()
    return {
      card,
      prompt: buildPrompt(
        id,
        board.name,
        agentCli(),
        store === defaultStore({}) ? undefined : store,
      ),
    }
  }

  /** The focused workspace, a local one, read from Orca on every call; null when there is none. */
  async function focusedWs(): Promise<Ws | null> {
    const ctx = await orca.host.call('workspace.readContext')
    if (!ctx?.workspaceId) return null
    const { workspaces } = await orca.host.call('workspace.list')
    const w = workspaces.find((x) => x.id === ctx.workspaceId && isLocal(x))
    return w ? { id: w.id, name: w.name, path: w.path } : null
  }

  /** The targets in the focused workspace: its chats (a prompt to an existing agent, so agent:read to
   * list them and agent:launch) and a new agent of each installed agent (agent:launch). `chatError`
   * says why no chat could be read; `chats` are the rows the chat targets came from. */
  async function targets(): Promise<{
    targets: SendTarget[]
    workspace: string | null
    chatError: string | null
    chats: CliAgent[]
  }> {
    const none = { targets: [], workspace: null, chatError: null, chats: [] }
    if (!granted('agent:launch')) return none
    const ws = await focusedWs()
    if (!ws) return none
    let chats: CliAgent[] = []
    let chatError: string | null = null
    const readChats = async () => {
      try {
        chats = await chatsNow()
      } catch (raw) {
        const e = raw as Failure
        chatError = String(e?.message ?? e)
        orca.log(`chats: ${chatError}`)
      }
    }
    const [agents] = await Promise.all([installedNow(), granted('agent:read') && readChats()])
    return { targets: targetsIn(ws, true, chats, agents), workspace: wsLabel(ws), chatError, chats }
  }

  /** Whether a terminal agent, in any state, runs in the focused workspace (agent:read): the picker's
   * note. Read for the preview only, never for a send. */
  async function terminalsRunning(): Promise<boolean> {
    if (!granted('agent:read')) return false
    const ws = await focusedWs()
    if (!ws) return false
    try {
      const { agents } = await orca.host.call('agents.list', { workspaceId: ws.id })
      return agents.some((a) => !!a.terminalId)
    } catch (raw) {
      orca.log(`agents.list for ${ws.id}: ${(raw as Failure).message}`)
      return false
    }
  }

  orca.panels.handle('kanban.sendPreview', async ({ id, board: b }) => {
    const { prompt } = await sendable(id, b)
    return {
      prompt,
      targets: (await targets()).targets,
      terminalsRunning: await terminalsRunning(),
      surface: await surfaceNow(),
      agent: await agentNow(),
      canChat: !!orcaBin(),
    }
  })

  orca.panels.handle('kanban.setSurface', async ({ surface }) => {
    const s = parseSurface(surface)
    if (!s) throw new Error('surface must be chat or terminal')
    await orca.storage.set(SURFACE_KEY, s)
    return { surface: s }
  })

  orca.panels.handle('kanban.send', async (input) => {
    const { id, board: b, target, prompt: seen, extra, surface: sf } = input
    const { card, prompt } = await sendable(id, b)
    if (seen !== prompt)
      throw new Error('The card changed since the preview: look at the prompt again before sending')
    // Before the target and the cooldown: a refused text sends nothing and shuts no gate.
    const text = withExtra(prompt, extra)
    const choice = target as SendChoice | undefined
    const key =
      choice?.kind === 'chat'
        ? `chat:${choice.sessionId}`
        : choice?.kind === 'new'
          ? `new:${choice.agent}:${choice.workspaceId}`
          : ''
    const now = await targets()
    const t = now.targets.find((x) => x.key === key)
    if (!t) {
      const where = now.workspace ? `in ${now.workspace}` : 'in the focused workspace'
      const why =
        choice?.kind === 'chat'
          ? now.chatError
            ? `The chats ${where} could not be read: ${now.chatError}.`
            : `That chat is not one ${where} that is idle or working now.`
          : choice?.kind === 'new'
            ? now.targets.some((x) => x.kind === 'new' && x.workspaceId === choice.workspaceId)
              ? `That agent is not one Orca lists as installed now.`
              : `That workspace is not the one in focus in Orca now.`
            : `That target is not one Orca lists ${where}.`
      throw new Error(`${why} Nothing was sent: pick again from the refreshed list.`)
    }
    const surface = parseSurface(sf)
    if (t.kind === 'new' && !surface)
      throw new Error(
        'Say whether the new agent starts as a chat or in a terminal. Nothing was sent.',
      )
    if (t.kind === 'new' && surface === 'chat' && !orcaBin())
      throw new Error(
        `Orca's command-line tool was not found, so a chat cannot start here. Nothing was sent: pick Terminal under Open in.`,
      )
    // One send per target at a time, and a pause after each: a double press or a second page sends nothing.
    if ((busyUntil.get(t.key) ?? 0) > SEND_COOLDOWN.now())
      throw new Error(
        `A card just went to ${t.label} in ${t.workspace}. Nothing was sent: wait a few seconds and try again.`,
      )
    busyUntil.set(t.key, Infinity)
    let terminalId: string | null
    let started: Started | undefined
    // The new agent whose tab takes the card's name: a chat's session id, or a terminal's handle.
    let named: { chat?: string | null; terminal?: string | null } | null = null
    // The session the prompt went to, as far as Orca named it.
    let link: Link
    let cardError: string | null
    try {
      try {
        if (t.kind === 'chat') {
          const out = await orcaRun(
            ['agent', 'send', '--id', `orca_session_id:${t.sessionId}`, '--text', text, '--json'],
            ORCA_TIMEOUTS.sendMs,
          )
          let answer: { ok?: boolean; error?: unknown } | null = null
          try {
            answer = JSON.parse(out)
          } catch {}
          if (!answer || answer.ok === false)
            throw new Error(
              `${t.label} in ${t.workspace} did not take the prompt${cliError(answer) ? `: ${cliError(answer)}` : ''}`,
            )
          terminalId = null
          const row = now.chats.find((a) => a.orcaSessionId === t.sessionId)
          link = { chat: t.sessionId, workspace: t.workspaceId, agent: row?.agent }
        } else if (surface === 'chat') {
          // The terminal handle of a fallback is Orca's CLI handle, not a host terminal id: no Show.
          const launched = parseLaunch(
            await orcaRun(chatLaunchArgs(t.workspaceId, text, t.agent), ORCA_TIMEOUTS.launchMs),
          )
          started = launched.started
          terminalId = null
          named = launched
          link = {
            chat: launched.chat,
            terminal: launched.terminal,
            workspace: t.workspaceId,
            agent: t.agent,
          }
        } else {
          terminalId = (
            await orca.host.call('agent.launch', {
              workspaceId: t.workspaceId,
              agent: t.agent,
              prompt: text,
            })
          ).terminalId
          // The host answers when the terminal exists. Orca hands the prompt over the way it does for
          // that agent (on the command line that starts it, or typed into the agent once it is up) and
          // never confirms that it took it; it logs "agent.launch: the prompt did not reach
          // <terminal>" to this plugin's log when its hand-off fails.
          started = { surface: 'terminal', why: null, delivery: 'pending', warning: null }
          link = { terminal: terminalId, workspace: t.workspaceId, agent: t.agent }
          named = { terminal: terminalId }
        }
      } catch (raw) {
        const e = raw as Failure
        if (t.kind === 'new' && e?.orcaCode === 'agent_launch_surface_unavailable') {
          // Orca's own reason, unless it is only the code again.
          const reason = (e.orcaReason ?? '').trim().replace(/\.$/, '')
          throw new Error(
            `Orca cannot open ${t.agentName} as a chat here${reason && !/^[a-z_]+$/.test(reason) ? `: ${reason}` : ''}. Nothing was sent: pick Terminal under Open in.`,
            { cause: raw },
          )
        }
        // A call that timed out after it started may have gone through: say so, never "not sent".
        if (e?.timedOut || e?.code === 'timeout') {
          orca.log(`send of ${card.id} to ${t.label} timed out: ${e.message}`)
          throw new Error(
            `${t.label} in ${t.workspace} did not answer in time: the card may have been sent. Look there before sending it again.`,
            { cause: raw },
          )
        }
        // A launch whose outcome Orca could not establish (an operation id, an agent that may already
        // be running, an answer that cannot be read, a process that ended with no readable error)
        // may have started the agent: say so, and never retry. A spawn error, or an error code Orca
        // raises before it starts anything, is a plain failure.
        if (
          t.kind === 'new' &&
          surface === 'chat' &&
          (e?.unknownOutcome ||
            e?.orcaCode === 'agent_session_operation_unknown' ||
            e?.operationId ||
            (e?.exited && !e.orcaCode))
        ) {
          orca.log(`send of ${card.id} to ${t.label}: launch outcome unknown: ${e.message}`)
          throw new Error(
            `Orca could not tell whether ${t.label} in ${t.workspace} started: the card may have been sent. Look there before sending it again.`,
            { cause: raw },
          )
        }
        throw e
      }
      if (terminalId) sentTo.add(terminalId)
      orca.log(`sent ${card.id} to ${t.label} in ${t.workspace}`)
      if (t.kind === 'new')
        await orca.storage
          .set(AGENT_KEY, t.agent)
          .catch((e: unknown) =>
            orca.log(`agent: could not remember ${t.agent}: ${(e as Error)?.message ?? e}`),
          )
      // The card moves to progress only when the prompt is known to be going: a send Orca accepted,
      // or a host launch that hands it to the new terminal. Either way the session is recorded. The
      // move names the status the send saw, so a card the agent has since moved keeps its status.
      const going = !started || started.delivery === 'delivered' || started.delivery === 'pending'
      cardError = await recordSession(b, card.id, link, going ? card.status : null, 'Sent')
    } finally {
      // The gate stays shut for the cooldown whatever happened, a timeout included.
      busyUntil.set(t.key, SEND_COOLDOWN.now() + SEND_COOLDOWN.ms)
    }
    // Best effort, and not awaited: a slow rename never holds up the answer, and nameTab never throws.
    if (named) {
      const renaming = nameTab(card, named)
      RENAMES.add(renaming)
      void renaming.finally(() => RENAMES.delete(renaming))
    }
    return {
      target: t,
      terminalId,
      ...(started ? { started } : {}),
      ...(cardError ? { cardError } : {}),
    }
  })

  /** Names a new agent's tab after `card` (`<id> <title>`, in place of the start of the prompt that
   * Orca names it after) through Orca's CLI: a chat by its session id, a terminal by its handle.
   * Never throws: a rename that fails, or one skipped because Orca's CLI is missing or the launch
   * named no session, goes to the log with the card's id. */
  async function nameTab(
    card: Card,
    session: { chat?: string | null; terminal?: string | null },
  ): Promise<void> {
    try {
      if (!orcaBin()) {
        orca.log(`tab of ${card.id} not named: Orca's command-line tool was not found`)
        return
      }
      const args = tabRenameArgs(
        session,
        tabName(card.id, typeof card.title === 'string' ? card.title : ''),
      )
      if (!args) {
        orca.log(`tab of ${card.id} not named: Orca's launch named no session`)
        return
      }
      const out = await orcaRun(args, ORCA_TIMEOUTS.renameMs)
      let answer: { ok?: boolean; error?: unknown } | null = null
      try {
        answer = JSON.parse(out)
      } catch {}
      if (!answer || answer.ok === false)
        throw new Error(
          `orca ${args[0]} rename refused: ${cliError(answer) ?? 'no readable answer'}`,
        )
    } catch (e) {
      orca.log(`tab of ${card.id} not named: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** Records a session on the card (a send's, or a resumed one's new terminal), and with `seen`, the
   * status the send saw, moves the card to progress if it still has that status, in one CLI write;
   * answers why it failed, or null. What `done` names (`Sent`, `Resumed`) has happened whatever this
   * answers. */
  async function recordSession(
    b: unknown,
    id: string,
    link: Link,
    seen: string | null,
    done: string,
  ): Promise<string | null> {
    const args = sessionArgs(id, link, seen)
    if (!args) return null
    try {
      const board = trusted(b)
      await boardRaw(board.file, args)
      orca.panels.post('kanban.changed', { mtime: mtimeOf(board), board: board.file })
      return null
    } catch (raw) {
      const message = String((raw as Failure)?.message ?? raw)
      orca.log(`${done.toLowerCase()} ${id}, but the card was not updated: ${message}`)
      return `${done}, but the card could not be updated: ${message}`
    }
  }

  /** Card `id` of board `b`, read by the worker, for a request about its sessions. */
  async function sessionCard(b: unknown, id: unknown): Promise<Card> {
    const board = trusted(b)
    if (typeof id !== 'string' || !ID.test(id)) throw new Error(`Invalid card id: ${id}`)
    return showOf(board, id)
  }

  // Show: a terminal this worker sent a card to, or one recorded on the card the page names.
  orca.panels.handle('kanban.showAgent', async ({ terminalId, board: b, id }) => {
    if (typeof terminalId !== 'string' || !terminalId)
      throw new Error('Only an agent a card was sent to opens from here')
    if (b !== undefined || id !== undefined) {
      const card = await sessionCard(b, id)
      if (!card.sessions?.some((s) => s.kind === 'terminal' && s.terminal === terminalId))
        throw new Error(`That terminal is not one of the sessions recorded on ${card.id}`)
    } else if (!sentTo.has(terminalId))
      throw new Error('Only an agent a card was sent to opens from here')
    return { focused: (await orca.host.call('terminal.focus', { terminalId })).focused }
  })

  // The live state of every session on a board's cards: one `orca agent list --json` run for the
  // chats, `workspace.list` for the names, and host `agents.list` once for each workspace a terminal session names and each worktree of a
  // listed chat whose session names its conversation (the conversation each chat runs now). A
  // terminal session of an active card that names no conversation takes the one its row reports
  // (fillsOf), so Resume can reopen it: one CLI write each, then `kanban.changed`.
  orca.panels.handle('kanban.sessions', async ({ board: b, ids: named }): Promise<LiveSessions> => {
    const board = trusted(b)
    if (
      named !== undefined &&
      (!Array.isArray(named) ||
        named.length > MAX_IDS ||
        !named.every((x) => typeof x === 'string'))
    )
      throw new Error('Invalid card ids')
    const shown = new Set(named ?? [])
    const archived = shown.size ? (await archiveOf(board).read).filter((c) => shown.has(c.id)) : []
    const active = (await listOf(board)).cards
    const sessions = [...active, ...archived].flatMap((c) => c.sessions ?? [])
    if (!sessions.length) return { sessions: {}, workspaces: {} }
    const failed = (what: string) => (raw: unknown) => {
      orca.log(`sessions: ${what}: ${(raw as Failure)?.message ?? raw}`)
      return null
    }
    // Without agent:read nothing is read of Orca's agents: every session is unknown. The workspace
    // list still names their workspaces.
    const read = granted('agent:read')
    const [chats, listed] = await Promise.all([
      read && sessions.some((s) => s.kind === 'chat')
        ? chatsNow().catch(failed('orca agent list'))
        : Promise.resolve(null),
      orca.host.call('workspace.list').catch(failed('workspace.list')),
    ])
    const workspaces: Ws[] | null =
      listed?.workspaces.map((w) => ({ id: w.id, name: w.name, path: w.path })) ?? null
    const ids = new Set(
      sessions
        .map((s) => (s.kind === 'terminal' ? listIdOf(s, workspaces) : chatListIdOf(s, chats)))
        .filter((id): id is string => !!id),
    )
    const agents = new Map<string, HostAgent[] | null>()
    if (read)
      await Promise.all(
        [...ids].map(async (workspaceId) =>
          agents.set(
            workspaceId,
            await orca.host
              .call('agents.list', { workspaceId })
              .then((r) => r.agents)
              .catch(failed(`agents.list for ${workspaceId}`)),
          ),
        ),
      )
    let filled = false
    for (const f of read ? fillsOf(active, { workspaces, agents }) : []) {
      const args = sessionArgs(
        f.id,
        { terminal: f.terminal, resume: f.resume, agent: f.agent },
        null,
      )
      try {
        if (args) await boardRaw(board.file, args)
        filled = true
      } catch (raw) {
        failed(`recording the session of ${f.id} in ${f.terminal}`)(raw)
      }
    }
    if (filled) orca.panels.post('kanban.changed', { mtime: mtimeOf(board), board: board.file })
    return liveOf(sessions, { workspaces, complete: read && !listed?.truncated, chats, agents })
  })

  // A terminal agent's conversation reaches its card with no panel open too: each status change
  // that names a terminal and the conversation it runs reads the board of that terminal's workspace
  // (the CLI's rule from its folder). When an active card holds that terminal with no conversation,
  // the workspace's agents.list, which names the agent, gives the fills (fillsOf), written as above.
  // One change at a time; listOf runs the CLI again only once the board changed.
  let statusFills: Promise<void> = Promise.resolve()
  async function fillFromStatus(e: {
    workspaceId: string | null
    workspaceListId?: string
    terminalId?: string
    sessionId?: string
  }): Promise<void> {
    const { terminalId: terminal, sessionId: resume } = e
    const listId = e.workspaceListId ?? e.workspaceId
    if (!granted('agent:read') || !terminal || !resume || !listId) return
    const { workspaces } = await orca.host.call('workspace.list')
    const w = workspaces.find((x) => x.id === listId)
    const board = w && isLocal(w) ? remember(boardOf(home(), w.path)) : null
    if (!w || !board) return
    const active = (await listOf(board)).cards
    const held = active
      .flatMap((c) => c.sessions ?? [])
      .filter((s) => s.kind === 'terminal' && s.terminal === terminal)
    if (!held.some((s) => !s.resume)) return
    const rows = (await orca.host.call('agents.list', { workspaceId: w.id })).agents
    const listed = workspaces.map((x) => ({ id: x.id, name: x.name, path: x.path }))
    let filled = false
    for (const f of fillsOf(active, { workspaces: listed, agents: new Map([[w.id, rows]]) })) {
      const args = sessionArgs(
        f.id,
        { terminal: f.terminal, resume: f.resume, agent: f.agent },
        null,
      )
      try {
        if (args) await boardRaw(board.file, args)
        filled = true
      } catch (raw) {
        orca.log(
          `agent status: recording the session of ${f.id} in ${f.terminal}: ${(raw as Failure)?.message ?? raw}`,
        )
      }
    }
    if (filled) orca.panels.post('kanban.changed', { mtime: mtimeOf(board), board: board.file })
  }
  orca.events.on('agent.status.changed', (e) => {
    statusFills = statusFills
      .then(() => fillFromStatus(e))
      .catch((raw) => orca.log(`agent status: ${(raw as Failure)?.message ?? raw}`))
  })

  // Resume: a closed terminal session recorded on the card, by its agent session id, in its own
  // workspace. The new terminal is recorded on the same entry; nothing else on the card changes.
  orca.panels.handle('kanban.resume', async ({ id, board: b, resume }) => {
    const card = await sessionCard(b, id)
    const s =
      typeof resume === 'string' && resume
        ? card.sessions?.find((x) => x.kind === 'terminal' && x.resume === resume)
        : undefined
    if (!s) throw new Error(`That session is not a terminal session recorded on ${card.id}`)
    if (!resumable(s.agent))
      throw new Error(
        `Orca cannot resume ${s.agent ? `${s.agent} sessions` : 'a session of an agent the card does not name'}`,
      )
    const workspaceId = s.workspace ?? s.worktree
    if (!workspaceId) throw new Error('The card does not say which workspace that session ran in')
    const { terminalId, started } = await orca.host.call('agent.resume', {
      workspaceId,
      agent: s.agent,
      sessionId: s.resume!,
    })
    orca.log(
      `resumed a session of ${card.id} in ${workspaceId}${started ? '' : ' (already running)'}`,
    )
    const cardError = await recordSession(
      b,
      card.id,
      { terminal: terminalId, resume: s.resume },
      null,
      'Resumed',
    )
    return { terminalId, started, ...(cardError ? { cardError } : {}) }
  })

  orca.panels.handle('kanban.agents', () => agents())
  // Turning on writes the skill in each folder that can take it, then stores `on` once one holds it,
  // so a write that failed everywhere leaves the person unasked. Turning off stores `off` and deletes
  // only Agent Kanban's skill folder from each folder that can take it (one where something else
  // stands at the path has nothing of ours to delete); a start never writes under the skills folders
  // after that. An edited copy is deleted only with `discard`: without it, turning off answers the
  // state as it is, naming the edited copy, so the panel asks first; the check is made here, at the
  // press, since the file may have changed after the panel last read the state. Each folder is tried
  // whatever happens in the other, and the first failure is reported once the panels have the state
  // it left.
  orca.panels.handle('kanban.setAgents', async ({ on, discard }) => {
    await agentsReady
    if (on !== true && on !== false) throw new Error('on must be true or false')
    let failed: unknown = null
    if (on) {
      const { problem } = await agents()
      if (problem) throw new Error(`Agent Kanban leaves the skill alone: ${problem}`)
      failed = installAgents()
      if ((await agents()).on) await orca.storage.set(AGENTS_KEY, 'on')
    } else {
      const now = await agents()
      if (now.edited && discard !== true) return now
      await orca.storage.set(AGENTS_KEY, 'off')
      unwritten.clear()
      for (const p of usable())
        try {
          orca.log(`agent skill in ${shownPath(p.dir)}: ${removeSkill(p.dir)}`)
        } catch (e) {
          failed ??= e
        }
    }
    const state = await agents()
    orca.panels.post('kanban.agents.changed', state)
    if (failed) throw failed
    return state
  })
}
