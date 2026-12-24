// Send to agent: the prompt the worker builds from a card it read itself, the name it gives a new
// agent's tab, and the targets it offers in the focused workspace. Pure functions of what Orca and
// the CLI answered, so the tests drive them directly.
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, posix, win32 } from 'node:path'
import type { SendTarget, Started, Surface } from './protocol'
/** An agent Orca can start: its id (what `agent.launch` and `--agent` take) and its name. */
export type Agent = { id: string; name: string }
/** The agent a new target starts when Orca's list of installed agents cannot be read. */
export const FALLBACK_AGENT: Agent = { id: 'claude', name: 'Claude' }
/** One line, with no control characters: the text goes in a label, a tab title or a prompt. */
export const oneLine = (s: string): string =>
  s
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/ {2,}/g, ' ')
    .trim()

/** The most characters the dialog's "Add to the prompt" field takes. The page's field has the same
 * limit (`SEND_EXTRA_MAX` in ui/model.ts); a test keeps them equal. */
export const EXTRA_MAX = 2000

/** `prompt` followed, after a space, by `extra`, the words the person typed in the dialog's "Add to
 * the prompt" field, flattened to one line. Orca hands a new terminal's prompt to the agent on the
 * command line that starts it, quoted for the terminal's shell, or types it into the agent once it
 * is up: for some agents (Gemini CLI), and on Windows' cmd and PowerShell for a prompt holding a
 * control character. Typed in, a line break would submit the prompt early, so one line keeps it whole
 * for every agent. The base prompt carries no card text, so `extra` is the only text from the page. Nothing, or text that is empty once
 * flattened, leaves `prompt` as it is; a value that is not a string, or a string over `EXTRA_MAX`
 * characters, throws. The text goes as the person typed or pasted it, as it would in the agent's own
 * input, only flattened to one line. */
export function withExtra(prompt: string, extra: unknown): string {
  if (extra === undefined) return prompt
  if (typeof extra !== 'string')
    throw new Error('The text added to the prompt is not text. Nothing was sent.')
  if (extra.length > EXTRA_MAX)
    throw new Error(
      `The text added to the prompt is longer than ${EXTRA_MAX} characters. Nothing was sent.`,
    )
  const line = oneLine(extra)
  return line ? `${prompt} ${line}` : prompt
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
/** A path a shell reads as one plain word: no space, quote, `$`, backtick or other metacharacter.
 * `:` and `/` are allowed for a Windows drive path, which is written with forward slashes. */
const PLAIN_PATH = /^~?[A-Za-z0-9._/+@:-]+$/

/** The path as a prompt shows it: forward slashes everywhere (a Windows `\` is an escape to some
 * shells, and CMD, PowerShell and bash all read `C:/x/y` as one word), and the home folder as `~`
 * where the shell expands it. `platform` is the one the path is written for, which is not always
 * the one the test runs on: Linux and macOS get `~`, Windows keeps the full path. */
export function shownPath(
  cli: string,
  home: string = homedir(),
  platform: string = process.platform,
): string {
  const p = cli.replace(/\\/g, '/')
  // `~` is a shell expansion: Git Bash and PowerShell do it, CMD does not, so Windows keeps the
  // full path there.
  if (platform === 'win32') return p
  const h = home.replace(/\/+$/, '')
  return h && p.startsWith(`${h}/`) ? `~${p.slice(h.length)}` : p
}

/** One line: `Board card <id>:`, the guide to run (`<cli> prime`), the command that shows the card,
 * and the workflow (the card stays in progress through the back-and-forth; when the work is done
 * and only the user's check is left, a note on what it did and how it tested it, then review; the
 * send itself moves the card to progress). Only values the worker resolved go in (the card id it
 * found on the board, the board's registry name, the CLI it runs), never card text: a session that
 * dropped to a shell while Orca still lists it as an agent runs nothing of the card's. */
export function buildPrompt(id: string, board: string, cli: string, store?: string): string {
  if (!NAME.test(id)) throw new Error(`Invalid card id: ${id}`)
  if (!NAME.test(board)) throw new Error(`Invalid board name: ${board}`)
  // Both paths are written the way a prompt shows them (shownPath), here rather than at the call
  // site: a Windows path is a backslash path until this point, and one that reached the test below
  // raw would be refused as unquotable in a prompt that shows it perfectly well.
  const cliShown = shownPath(cli)
  if (!PLAIN_PATH.test(cliShown))
    throw new Error(`The kanban CLI path ${cli} has characters a prompt cannot carry as one word`)
  // A store other than the default (KANBAN_HOME) is named in the command, as an absolute path.
  const storeShown = store === undefined ? undefined : shownPath(store)
  if (storeShown !== undefined && (!isAbsolute(store!) || !PLAIN_PATH.test(storeShown)))
    throw new Error(
      `The board store ${store} must be an absolute path a prompt can carry as one word`,
    )
  const env = storeShown === undefined ? '' : `KANBAN_HOME=${storeShown} `
  return `Board card ${id}: first run ${env}${cliShown} prime and follow it, then ${env}${cliShown} --board ${board} show ${id} for the details. Keep the card in progress while we go back and forth. When the work is done and only my check is left, note what you did and how you tested it, then move the card to review.`
}

export type Ws = { id: string; name: string; path: string }
const folderOf = (ws: Ws) => basename(ws.path.replace(/\/+$/, ''))
/** A workspace as a person tells it apart: its folder, and Orca's name for it when that differs
 * (many worktrees are named after their branch, such as master). */
export const wsLabel = (ws: Ws): string =>
  ws.name && ws.name !== folderOf(ws) ? `${folderOf(ws)} · ${oneLine(ws.name)}` : folderOf(ws)

/** An agent as `orca agent list --json` lists it: a chat (`kind: 'chat'`) or a terminal agent. */
export type CliAgent = {
  orcaSessionId: string | null
  kind: string
  state: string
  worktreeId: string | null
  hostId: string | null
  title: string | null
  agent: string | null
  updatedAt: number | null
}

/** An Orca session id: a UUID, or `claude_<hex>_…` and the like. It goes to the CLI after the
 * `orca_session_id:` prefix, so it never reads as an option; it is still kept to plain characters. */
const SESSION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/
const text = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/** The agents of `orca agent list --json` (`{ ok, result: { agents } }`); anything else is an error. */
export function parseAgentList(stdout: string): CliAgent[] {
  let data: { ok?: boolean; error?: unknown; result?: { agents?: unknown } } | null
  try {
    data = JSON.parse(stdout)
  } catch {
    throw new Error('orca agent list did not answer JSON')
  }
  if (data?.ok === false) throw new Error(cliError(data) ?? 'orca agent list failed')
  const agents = data?.result?.agents
  if (!Array.isArray(agents)) throw new Error('orca agent list answered no agents list')
  return agents
    .filter((a: unknown): a is Record<string, unknown> => !!a && typeof a === 'object')
    .map((a) => ({
      orcaSessionId: text(a.orcaSessionId),
      kind: String(a.kind),
      state: String(a.state),
      worktreeId: text(a.worktreeId),
      hostId: text(a.hostId),
      title: text(a.title),
      agent: text(a.agent),
      updatedAt: typeof a.updatedAt === 'number' ? a.updatedAt : null,
    }))
}

/** An agent id as Orca writes them (`claude`, `qwen-code`, `qoder-cn`): it goes to Orca's CLI after
 * `--agent` and to the host's `agent.launch`. */
const AGENT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** The agents of `orca agent installed --json` (`{ ok, result: { agents: [{ id, name, default }] } }`),
 * Orca's default agent first, then in Orca's order; an entry without a usable id is left out, and one
 * without a name goes by its id. Anything else is an error. */
export function parseInstalled(stdout: string): Agent[] {
  let data: { ok?: boolean; error?: unknown; result?: { agents?: unknown } } | null
  try {
    data = JSON.parse(stdout)
  } catch {
    throw new Error('orca agent installed did not answer JSON')
  }
  if (data?.ok === false) throw new Error(cliError(data) ?? 'orca agent installed failed')
  const agents = data?.result?.agents
  if (!Array.isArray(agents)) throw new Error('orca agent installed answered no agents list')
  const out: Agent[] = []
  const add = (a: unknown) => {
    const row = (a && typeof a === 'object' ? a : {}) as Record<string, unknown>
    const id = text(row.id)
    if (id && AGENT_ID.test(id) && !out.some((x) => x.id === id))
      out.push({ id, name: oneLine(text(row.name) ?? '') || id })
  }
  agents.filter((a) => a?.default === true).forEach(add)
  agents.forEach(add)
  return out
}

/** The label of a new agent target: `New <name> agent`, or `New <name>` when the name already says
 * agent (`Claude Agent Teams`). */
export const newLabel = (name: string): string =>
  /\bagents?\b/i.test(name) ? `New ${name}` : `New ${name} agent`

/** The message of an `{ ok: false, error }` answer of the Orca CLI, when it has one. */
export function cliError(data: unknown): string | null {
  const e = (data as { error?: unknown } | null)?.error as
    string | { message?: unknown } | undefined
  return typeof e === 'string' ? e : typeof e?.message === 'string' ? e.message : null
}

/** A chat takes a prompt when it is idle (`done`), or working: the Orca CLI queues the prompt behind
 * its turn. One that is blocked or waiting is asking the person something. On this machine only. */
export const chatTakes = (a: CliAgent): boolean =>
  a.kind === 'chat' &&
  (a.state === 'done' || a.state === 'working') &&
  SESSION.test(a.orcaSessionId ?? '') &&
  (a.hostId === 'local' || a.hostId === null)

/** Whether the CLI's `worktreeId` is workspace `ws` of the host API: the same id (`folder:<uuid>`,
 * `<repo-uuid>::<path>`), or a `<repo-uuid>::<path>` whose path is the workspace's. */
export function inWorkspace(worktreeId: string | null, ws: Ws): boolean {
  if (!worktreeId) return false
  if (worktreeId === ws.id) return true
  const at = worktreeId.indexOf('::')
  const trim = (p: string) => p.replace(/\/+$/, '') || '/'
  return at > 0 && trim(worktreeId.slice(at + 2)) === trim(ws.path)
}

/** The chats of the focused workspace `ws` that take a prompt, the most recently active first. */
export function chatTargetsIn(ws: Ws, chats: readonly CliAgent[]): SendTarget[] {
  return chats
    .filter((a) => inWorkspace(a.worktreeId, ws) && chatTakes(a))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .map((a) => ({
      kind: 'chat',
      key: `chat:${a.orcaSessionId}`,
      sessionId: a.orcaSessionId!,
      state: a.state === 'done' ? 'idle' : 'working',
      workspaceId: ws.id,
      workspace: wsLabel(ws),
      label: oneLine(a.title || a.agent || 'Chat') || 'Chat',
    }))
}

/** Orca's command-line tool, the only way to prompt a chat (the host API has no call for it). Found
 * where Orca installs it, never on the PATH on Linux: there `/usr/bin/orca` is the GNOME screen
 * reader. Windows is the exception: there Orca sets neither `ORCA_CLI_COMMAND` (it empties it for a
 * local session) nor `ORCA_CLI_BIN_DIR` (it is set on every platform but win32). Nothing in the
 * worker's environment names the CLI, but the worker runs Orca's own binary, so `<install>/resources
 * /bin` — where `orca.exe` sits, beside the `Orca.exe` at `execPath` — is derived from `execPath`.
 * The PATH is searched after it, for an unpacked or developer build whose resources folder differs.
 * The screen-reader name clash does not exist on Windows, and only `orca.exe` and `orca.cmd` are
 * considered, so an unrelated `orca` (an audio tool) is never taken. */
export function findOrcaCli(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
  platform: string = process.platform,
  usable: (p: string) => boolean = executable,
  execPath: string = process.execPath,
): string | null {
  // The separators are the ones the platform named writes, not the host's: a Linux path joined with
  // `\` is not the path Orca installed the CLI at, and the check below would refuse it.
  const p = platform === 'win32' ? win32 : posix
  const candidates = [
    env.ORCA_CLI_COMMAND,
    env.ORCA_CLI_BIN_DIR && p.join(env.ORCA_CLI_BIN_DIR, 'orca'),
    platform === 'linux' &&
      env.ORCA_USER_DATA_PATH &&
      p.join(env.ORCA_USER_DATA_PATH, 'linux-orca-cli-shim', 'orca'),
    platform === 'linux' && p.join(home, '.config', 'orca', 'linux-orca-cli-shim', 'orca'),
  ]
  for (const c of candidates)
    if (c && p.isAbsolute(c) && !SCREEN_READERS.includes(c) && usable(c)) return c
  if (platform !== 'win32') return null
  const beside = p.join(p.dirname(execPath), 'resources', 'bin')
  const own = WIN_NAMES.map((n) => p.join(beside, n)).find(usable)
  return own ?? orcaOnPath(env, usable)
}
/** `orca.exe` first: `execFile` runs it directly, while a `.cmd` needs a shell (`execFile` refuses one
 * since Node 18.20). Orca's `resources/bin` holds both, so the exe is what a send actually uses. */
const WIN_NAMES = ['orca.exe', 'orca.cmd'] as const
/** The first `<dir>\orca.exe` or `<dir>\orca.cmd` on the PATH that exists; null when there is none.
 * Only absolute PATH entries are read, so a relative or empty one cannot name another folder's file. */
function orcaOnPath(
  env: Record<string, string | undefined>,
  usable: (p: string) => boolean,
): string | null {
  // `Path` is what Windows normally spells it; `process.env` is case-insensitive there, a plain
  // object a test passes is not.
  for (const dir of (env.PATH ?? env.Path ?? '').split(';')) {
    if (!dir || !win32.isAbsolute(dir)) continue
    for (const name of WIN_NAMES) {
      const p = win32.join(dir, name)
      if (usable(p)) return p
    }
  }
  return null
}
const SCREEN_READERS = ['/usr/bin/orca', '/bin/orca']
function executable(p: string): boolean {
  try {
    accessSync(p, constants.X_OK)
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/** The targets in the focused workspace `ws`: its chats (idle or working), then a new agent there
 * for each of `agents`, in their order. */
export function targetsIn(
  ws: Ws,
  launch: boolean,
  chats: readonly CliAgent[] = [],
  agents: readonly Agent[] = [FALLBACK_AGENT],
): SendTarget[] {
  const out: SendTarget[] = [...chatTargetsIn(ws, chats)]
  if (launch)
    for (const a of agents)
      out.push({
        kind: 'new',
        key: `new:${a.id}:${ws.id}`,
        agent: a.id,
        agentName: a.name,
        workspaceId: ws.id,
        workspace: wsLabel(ws),
        label: newLabel(a.name),
      })
  return out
}

/** The surface a request names, or null for anything else. */
export const parseSurface = (v: unknown): Surface | null =>
  v === 'chat' || v === 'terminal' ? v : null

/** What a new agent starts as when nothing valid is remembered. */
export const DEFAULT_SURFACE: Surface = 'chat'

/** The `--worktree` selector that names workspace `id` of the host API exactly (checked against
 * `orca worktree show`): a git worktree's id (`identity:<key>`) and a folder workspace's (`folder:<id>`)
 * are selectors as they are; a `<repo-uuid>::<path>` id goes after `id:`. Any other form is refused:
 * Orca would answer `selector_not_found` or take the wrong workspace. Never `active`, `current` or a
 * bare path: focus can move, and a path can match two registrations.
 *
 * The path after `::` is absolute as the host spells it: `/…` on Linux and macOS, `C:\…` or `C:/…`
 * on Windows (`orca worktree show --worktree id:3b…::C:\Users\me\code\app` answers that workspace,
 * and `C:/Users/me/code/app` resolves to it too). It is taken as it comes: backslashes are what the
 * host API's workspace id holds, and they stay, so the selector matches the one registration. */
export function worktreeSelector(id: string): string {
  const refuse = () =>
    new Error(
      `Orca's command line cannot name workspace ${oneLine(id)}, so it cannot start a chat there. Nothing was sent.`,
    )
  if (!id || /[\p{Cc}]/u.test(id) || id !== id.trim()) throw refuse()
  if (/^(identity|folder):\S+$/.test(id)) return id
  if (/^[A-Za-z0-9-]+::(?:[A-Za-z]:[\\/]|\/)\S.*$/.test(id)) return `id:${id}`
  throw refuse()
}

/** The arguments that start a new `agent` in workspace `workspaceId` as a chat, with `prompt`.
 * No `--focus`: the tab opens without taking focus from what the person is doing. */
export const chatLaunchArgs = (workspaceId: string, prompt: string, agent: string): string[] => [
  'agent',
  'launch',
  '--agent',
  agent,
  '--worktree',
  worktreeSelector(workspaceId),
  '--surface',
  'chat',
  '--prompt',
  prompt,
  '--json',
]

/** What a new agent became (`parseLaunch`): `chat` is a chat's Orca session id, `terminal` the handle
 * of a terminal Orca started instead; null when the answer carries none. */
export type Launched = { started: Started; chat: string | null; terminal: string | null }

/** What `orca agent launch --json` answered (`{ ok, result: { outcome: { kind }, receipt: { detail },
 * prompt: { outcome }, warning } }`, Orca's CLI `agents/agent-launch-request.js` and the host's launch
 * code): a `structured` outcome is a chat, a `terminal` one a terminal. `why` is Orca's reason when a
 * chat was asked for and a terminal started. A chat's `outcome.sessionId` is its Orca session id (the
 * `orcaSessionId` `orca agent list` gives it); a terminal's `outcome.handle` is its terminal handle.
 * The prompt outcome `journaled` (chat) or `handed-to-terminal` is delivered; `unconfirmed` and
 * `not-delivered` are Orca's own words; a missing or unknown one counts as unconfirmed.
 *
 * The CLI ran, so the launch may have started: an answer that is not JSON, has no known outcome or
 * says `ok: false` without an error code throws with `unknownOutcome` set, and the caller tells the
 * person to look before sending again. Only `ok: false` with an error code Orca raises before it
 * starts anything is a plain failure. */
export function parseLaunch(stdout: string): Launched {
  let data: {
    ok?: boolean
    result?: {
      outcome?: { kind?: unknown; sessionId?: unknown; handle?: unknown }
      receipt?: { detail?: unknown }
      prompt?: { outcome?: unknown }
      warning?: unknown
    }
  } | null
  try {
    data = JSON.parse(stdout)
  } catch {
    throw unknownLaunch('orca agent launch did not answer JSON')
  }
  if (!data || typeof data !== 'object') throw unknownLaunch('orca agent launch answered nothing')
  if (data.ok !== true) throw launchFailure(data)
  const r = data.result
  const kind = r?.outcome?.kind
  if (kind !== 'structured' && kind !== 'terminal')
    throw unknownLaunch('orca agent launch answered no known outcome')
  const said = r?.prompt?.outcome
  const delivery =
    said === 'journaled' || said === 'handed-to-terminal'
      ? 'delivered'
      : said === 'not-delivered'
        ? 'not-delivered'
        : 'unconfirmed'
  const note = typeof r?.warning === 'string' ? oneLine(r.warning) : ''
  const detail = typeof r?.receipt?.detail === 'string' ? oneLine(r.receipt.detail) : ''
  const id = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
  return {
    started: {
      surface: kind === 'structured' ? 'chat' : 'terminal',
      why: kind === 'structured' ? null : detail || 'Orca started it in a terminal',
      delivery,
      warning: note || null,
    },
    chat: kind === 'structured' ? id(r?.outcome?.sessionId) : null,
    terminal: kind === 'terminal' ? id(r?.outcome?.handle) : null,
  }
}

/** The name Send to agent gives a new agent's tab: `<id> <title>` as one line, or the id alone for an
 * empty title. The id is a card id, so the name never starts with `-`. */
export function tabName(id: string, title: string): string {
  if (!NAME.test(id)) throw new Error(`Invalid card id: ${id}`)
  const t = oneLine(title)
  return t ? `${id} ${t}` : id
}

/** The Orca CLI arguments that name a new agent's tab `name`: `orca chat rename` for a chat, by its
 * Orca session id (`--session` always: without it Orca renames the chat the CLI runs in), else
 * `orca terminal rename` for a terminal, by its handle (the host's launch, or a chat launch that
 * started a terminal). Null when `session` names neither. An id or handle that is not plain
 * characters, or an empty name (which resets a terminal's title), is refused. */
export function tabRenameArgs(
  session: { chat?: string | null; terminal?: string | null },
  name: string,
): string[] | null {
  if (!name) throw new Error('A tab name cannot be empty')
  const plain = (v: string): string => {
    if (!SESSION.test(v)) throw new Error(`Orca's command line cannot name session ${oneLine(v)}`)
    return v
  }
  if (session.chat)
    return ['chat', 'rename', '--session', plain(session.chat), '--name', name, '--json']
  if (session.terminal)
    return ['terminal', 'rename', '--terminal', plain(session.terminal), '--title', name, '--json']
  return null
}

const unknownLaunch = (message: string): Error =>
  Object.assign(new Error(message), { unknownOutcome: true })

/** The error of an answer that is `ok: false`: plain when it names an error code and no operation
 * (Orca refused before starting), else of unknown outcome. */
function launchFailure(data: unknown): Error {
  const e = (data as { error?: { code?: unknown; data?: { operationId?: unknown } } } | null)?.error
  const code = typeof e?.code === 'string' ? e.code : undefined
  const operationId = typeof e?.data?.operationId === 'string' ? e.data.operationId : undefined
  const message = cliError(data) ?? 'orca agent launch did not say it started an agent'
  const unknown = !code || !!operationId || code === 'agent_session_operation_unknown'
  return Object.assign(new Error(message), {
    ...(code ? { orcaCode: code } : {}),
    ...(operationId ? { operationId } : {}),
    ...(unknown ? { unknownOutcome: true } : {}),
  })
}

/** The variables the kanban CLI reads as the Orca session it runs in (cli/kanban_cli/model.py
 * `caller_session`). The worker's own CLI runs go without them, so none of its writes is recorded as
 * the write of a session the worker happens to run in. */
export const SESSION_ENV = [
  'ORCA_TERMINAL_HANDLE',
  'ORCA_PANE_KEY',
  'ORCA_WORKSPACE_ID',
  'ORCA_AGENT_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
] as const

/** `env` without the SESSION_ENV variables. */
export function withoutSession(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out = { ...env }
  for (const name of SESSION_ENV) delete out[name]
  return out
}

/** The session a send reached, as `kanban session` records it: a terminal or a chat, and what else
 * the worker knows of it. */
export type Link = {
  terminal?: string | null
  chat?: string | null
  pane?: string | null
  workspace?: string | null
  resume?: string | null
  agent?: string | null
}

/** The CLI arguments that record `link` on card `id`, and with `seen`, the status the send saw,
 * move it to progress in the same write if it still has that status. A link that names neither a
 * terminal nor a chat records nothing: then only the move, or null without `seen`. The values go
 * after `--`, so none is read as help or as another flag of the command line. */
export function sessionArgs(id: string, link: Link, seen: string | null): string[] | null {
  if (!link.terminal && !link.chat) return seen ? ['session', id, '--', '--progress', seen] : null
  const flags: string[] = []
  for (const k of ['terminal', 'chat', 'pane', 'workspace', 'resume', 'agent'] as const) {
    const v = link[k]
    if (v) flags.push(`--${k}`, v)
  }
  return ['session', id, '--', ...flags, ...(seen ? ['--progress', seen] : [])]
}
