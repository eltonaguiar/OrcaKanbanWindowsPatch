// Send to agent: the prompt, the targets in the focused workspace, and the worker's checks over a
// mock host (a card only from a board the worker resolved, a target only from what Orca lists now).
import './testenv'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { writePython } from './testenv'
import * as main from './worker'
import { launcherPath } from './agents'
import {
  buildPrompt,
  chatLaunchArgs,
  chatTargetsIn,
  EXTRA_MAX,
  findOrcaCli,
  inWorkspace,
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
  worktreeSelector,
  wsLabel,
  type CliAgent,
  type Ws,
} from './send'

const CARD = {
  id: 'web-96',
  project: 'web',
  title: 'JPEG $(touch /tmp/pwned) experiment',
  status: 'review',
  model: 'sonnet',
  ref: null,
  repo: 'site-backend',
  deps: [],
  check: null,
  parent: null,
  notes: [],
  verdict: null,
}

test('the prompt carries only the card id, the board name and the CLI path, never card text', () => {
  const prompt = buildPrompt('web-96', 'projects', '~/Documents/agent-kanban/cli/kanban')
  assert.equal(
    prompt,
    'Board card web-96: first run ~/Documents/agent-kanban/cli/kanban prime and follow it, then ~/Documents/agent-kanban/cli/kanban --board projects show web-96 for the details. Keep the card in progress while we go back and forth. When the work is done and only my check is left, note what you did and how you tested it, then move the card to review.',
  )
  // One line, so it goes in as a single message; the workflow is named in it. The send itself
  // moves the card to progress, so the prompt never asks the agent to move it there.
  assert.ok(!/[\r\n]/.test(prompt))
  for (const step of [
    'prime and follow it',
    'Keep the card in progress while we go back and forth.',
    'When the work is done and only my check is left, note what you did and how you tested it, then move the card to review.',
  ])
    assert.ok(prompt.includes(step), step)
  assert.ok(!/move the card to progress|move \S+ progress/.test(prompt))
  assert.throws(() => buildPrompt('web-96', '-rf', '/x/kanban'), /Invalid board name/)
  assert.throws(() => buildPrompt('$(id)', 'projects', '/x/kanban'), /Invalid card id/)
  for (const bad of [
    '/home/me/my plugins/kanban',
    '/x/$(id)/kanban',
    '/x/`id`/kanban',
    "/x/a'b/kanban",
    '/x/a;b/kanban',
  ]) {
    assert.throws(() => buildPrompt('web-96', 'projects', bad), /cannot carry as one word/)
  }
})

test('the CLI path shows the home folder as ~', () => {
  assert.equal(
    shownPath('/home/me/Documents/agent-kanban/cli/kanban', '/home/me', 'linux'),
    '~/Documents/agent-kanban/cli/kanban',
  )
  assert.equal(shownPath('/home/meant/cli/kanban', '/home/me', 'linux'), '/home/meant/cli/kanban')
  assert.equal(
    shownPath('/opt/orca/plugins/kanban/cli/kanban', '/home/me/', 'linux'),
    '/opt/orca/plugins/kanban/cli/kanban',
  )
  // Windows keeps the full path: CMD expands no `~`.
  assert.equal(
    shownPath('C:\\Users\\me\\AppData\\Roaming\\orca\\kanban', 'C:\\Users\\me', 'win32'),
    'C:/Users/me/AppData/Roaming/orca/kanban',
  )
})

const ws = (id: string, path: string): Ws => ({ id, name: basename(path), path })

test("targets: the focused workspace's chats, then a new agent there; nothing from elsewhere", () => {
  const f = ws('f', '/w/focus')
  const here = (n: number, extra: Partial<CliAgent> = {}) => chat(n, { worktreeId: 'f', ...extra })
  const chats = [here(1), here(2, { worktreeId: 'o' }), here(3, { state: 'blocked' })]
  assert.deepEqual(
    targetsIn(f, true, chats).map((t) => [t.key, t.label, t.workspace]),
    [
      [`chat:${sid(1)}`, 'Chat 1', 'focus'],
      ['new:claude:f', 'New Claude agent', 'focus'],
    ],
  )
  // A new agent of each agent given, in their order.
  const agents = [
    { id: 'codex', name: 'Codex' },
    { id: 'claude-agent-teams', name: 'Claude Agent Teams' },
  ]
  assert.deepEqual(
    targetsIn(f, true, [], agents).map((t) => [t.key, t.label, t.kind === 'new' && t.agent]),
    [
      ['new:codex:f', 'New Codex agent', 'codex'],
      ['new:claude-agent-teams:f', 'New Claude Agent Teams', 'claude-agent-teams'],
    ],
  )
  assert.deepEqual(targetsIn(f, true, [], []), [])
  assert.deepEqual(
    targetsIn(f, false, chats).map((t) => t.key),
    [`chat:${sid(1)}`],
  )
})

test("a workspace reads as its folder, with Orca's name when that differs", () => {
  assert.equal(wsLabel({ id: 'x', name: 'site-backend', path: '/w/site-backend/' }), 'site-backend')
  assert.equal(
    wsLabel({ id: 'x', name: 'master', path: '/w/site-ansible' }),
    'site-ansible · master',
  )
})

// The worker over a stub CLI that answers `show <id> --json` with CARD and `list` with it. A `session`
// call appends its argv, and the Orca session variables it received, to CLI_LOG; CLI_FAIL makes it fail.
const STUBS = mkdtempSync(join(tmpdir(), 'kanban-send-stub-'))
const CLI = join(STUBS, 'kanban')
const PYTHON = writePython(STUBS)
const CLI_LOG = join(STUBS, 'kanban-sessions.json')
const CLI_FAIL = join(STUBS, 'kanban-fail')
writeFileSync(
  CLI,
  `#!/usr/bin/env node
const fs = require('fs'); const a = process.argv.slice(2)
const card = ${JSON.stringify(CARD)}
if (a[0] === 'list') console.log(JSON.stringify({ updated: 'u', cards: [card] }))
else if (a[0] === 'session') {
  if (fs.existsSync(${JSON.stringify(CLI_FAIL)})) { console.error('kanban: another write held the board for 30s'); process.exit(1) }
  const log = ${JSON.stringify(CLI_LOG)}
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(ORCA_TERMINAL_HANDLE|ORCA_PANE_KEY|ORCA_WORKSPACE_ID|ORCA_AGENT_SESSION_ID|CLAUDE_CODE_SESSION_ID)$/.test(k)))
  fs.writeFileSync(log, JSON.stringify([...(fs.existsSync(log) ? JSON.parse(fs.readFileSync(log, 'utf8')) : []), { a, env }]))
} else if (a[1] === 'web-96') console.log(JSON.stringify(card))
else { console.error('kanban: no card ' + a[1]); process.exit(1) }
`,
)
chmodSync(CLI, 0o755)
/** The `kanban session` calls since the last cliWorld(), and the session variables each received. */
const cliSessions = (): { a: string[]; env: Record<string, string> }[] =>
  existsSync(CLI_LOG) ? JSON.parse(readFileSync(CLI_LOG, 'utf8')) : []
/** The `kanban session` argument lists since the last cliWorld(). */
const links = () => cliSessions().map((c) => c.a)
function cliWorld(fail = false) {
  rmSync(CLI_LOG, { force: true })
  if (fail) writeFileSync(CLI_FAIL, '')
  else rmSync(CLI_FAIL, { force: true })
}
const STORE = mkdtempSync(join(tmpdir(), 'kanban-send-store-'))
// A stand-in for Orca's CLI: `agent list --json` answers the chats in ORCA_CHATS, `agent installed`
// the agents in ORCA_INSTALLED, `agent send` answers accepted, `agent launch` a started chat, and
// `chat rename` and `terminal rename` renamed; ORCA_MODE makes them fail, hang or answer otherwise.
// Every call's argv goes to ORCA_LOG.
// No test runs the real Orca CLI, so no real session is ever listed or sent to.
const ORCA = join(STUBS, 'orca')
const ORCA_CHATS = join(STUBS, 'orca-chats.json')
const ORCA_INSTALLED = join(STUBS, 'orca-installed.json')
const ORCA_LOG = join(STUBS, 'orca-calls.json')
const ORCA_MODE = join(STUBS, 'orca-mode')
const ORCA_ENV = join(STUBS, 'orca-env.json')
writeFileSync(
  ORCA,
  `#!/usr/bin/env node
const fs = require('fs'); const a = process.argv.slice(2)
const log = ${JSON.stringify(ORCA_LOG)}
fs.appendFileSync(log, JSON.stringify(a) + '\\n')
const mode = fs.existsSync(${JSON.stringify(ORCA_MODE)}) ? fs.readFileSync(${JSON.stringify(ORCA_MODE)}, 'utf8') : ''
const fail = (m) => { process.stdout.write(JSON.stringify({ ok: false, error: { code: 'x', message: m } })); process.exit(1) }
if (a[0] === 'agent' && a[1] === 'list') {
  if (mode === 'fail-list') fail('the Orca runtime is not reachable')
  process.stdout.write(JSON.stringify({ ok: true, result: { agents: JSON.parse(fs.readFileSync(${JSON.stringify(ORCA_CHATS)}, 'utf8')), truncated: false } }))
} else if (a[0] === 'agent' && a[1] === 'installed') {
  if (mode === 'fail-installed') fail('the Orca runtime is not reachable')
  process.stdout.write(JSON.stringify({ ok: true, result: { agents: JSON.parse(fs.readFileSync(${JSON.stringify(ORCA_INSTALLED)}, 'utf8')) } }))
} else if (a[0] === 'agent' && a[1] === 'send') {
  if (mode === 'fail-send') fail('that chat is closed')
  if (mode === 'hang-send') { setTimeout(() => process.stdout.write(JSON.stringify({ ok: true, result: {} })), 3000); return }
  process.stdout.write(JSON.stringify({ ok: true, result: { requestId: 'r-1', accepted: true } }))
} else if (a[0] === 'agent' && a[1] === 'launch') {
  const out = (result) => process.stdout.write(JSON.stringify({ ok: true, result }))
  const failWith = (code, message, data) => { process.stdout.write(JSON.stringify({ ok: false, error: { code, message, ...(data ? { data } : {}) } })); process.exit(1) }
  if (mode === 'fail-launch') fail('Orca cannot open Claude as a chat there')
  if (mode === 'launch-unknown-op') failWith('agent_session_operation_unknown', 'Orca could not confirm the launch outcome', { operationId: 'op-9' })
  if (mode === 'launch-op-id') failWith('runtime_error', 'The connection dropped', { operationId: 'op-9' })
  if (mode === 'launch-surface') failWith('agent_launch_surface_unavailable', 'Claude cannot open as a chat here')
  if (mode === 'hang-launch') { setTimeout(() => out({ outcome: { kind: 'structured' } }), 3000); return }
  if (mode === 'launch-unknown') return out({ outcome: { kind: 'mystery' } })
  if (mode === 'launch-empty') return out({})
  if (mode === 'launch-notok') return process.stdout.write(JSON.stringify({ ok: false }))
  if (mode === 'launch-text') return process.stdout.write('started')
  if (mode === 'launch-terminal') return out({ outcome: { kind: 'terminal', handle: 'term_1' }, receipt: { detail: 'Chat is not available for Claude on this host' }, prompt: { delivery: 'submit', outcome: 'not-delivered' }, warning: 'The prompt was not typed.', operationId: 'op-1' })
  if (mode === 'launch-unconfirmed') return out({ outcome: { kind: 'structured', handle: 'chat_1', sessionId: 's-1' }, receipt: { detail: 'Started as a chat' }, prompt: { delivery: 'submit', outcome: 'unconfirmed' }, operationId: 'op-1' })
  if (mode === 'launch-warn') return out({ outcome: { kind: 'structured', handle: 'chat_1', sessionId: 's-1' }, prompt: { delivery: 'submit', outcome: 'journaled' }, warning: 'Setup scripts are still running.' })
  if (mode === 'launch-crash') process.exit(3)
  if (mode === 'launch-signal') process.kill(process.pid, 'SIGKILL')
  if (mode === 'launch-surface-bare') failWith('agent_launch_surface_unavailable', 'agent_launch_surface_unavailable')
  if (mode === 'launch-noid') return out({ outcome: { kind: 'structured' }, prompt: { delivery: 'submit', outcome: 'journaled' } })
  if (mode === 'launch-noid-unconfirmed') return out({ outcome: { kind: 'structured' }, prompt: { delivery: 'submit', outcome: 'unconfirmed' } })
  if (mode === 'launch-noprompt') return out({ outcome: { kind: 'structured', handle: 'chat_1', sessionId: 's-1' }, receipt: { detail: 'Started as a chat' } })
  if (mode === 'launch-env') fs.writeFileSync(${JSON.stringify(ORCA_ENV)}, JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(ORCA_|ANTIGRAVITY_|HERMES_SESSION_|UNRELATED_)/.test(k)))))
  out({ outcome: { kind: 'structured', handle: 'chat_1', sessionId: 's-1' }, receipt: { detail: 'Started as a chat' }, prompt: { delivery: 'submit', outcome: 'journaled', messageId: 'm-1' }, operationId: 'op-1' })
} else if ((a[0] === 'chat' || a[0] === 'terminal') && a[1] === 'rename') {
  if (mode === 'fail-rename') fail('no such session')
  if (mode === 'hang-rename') { setTimeout(() => process.stdout.write(JSON.stringify({ ok: true, result: {} })), 3000); return }
  if (mode === 'rename-notok') return process.stdout.write(JSON.stringify({ ok: false, error: 'renaming is not available' }))
  process.stdout.write(JSON.stringify({ ok: true, result: { renamed: true } }))
} else fail('unexpected command')
`,
)
chmodSync(ORCA, 0o755)
// One line per call, appended: calls that run at once never overwrite each other.
const orcaCalls = (): string[][] =>
  existsSync(ORCA_LOG)
    ? readFileSync(ORCA_LOG, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as string[])
    : []
const orcaSends = () => orcaCalls().filter((a) => a[1] === 'send')
const renames = () => orcaCalls().filter((a) => a[1] === 'rename')
/** Orca's installed agents, as `orca agent installed --json` lists them. */
const CLAUDE_ONLY = [{ id: 'claude', name: 'Claude', default: true }]
function orcaWorld(chats: unknown[] = [], mode = '', installed: unknown[] = CLAUDE_ONLY) {
  writeFileSync(ORCA_CHATS, JSON.stringify(chats))
  writeFileSync(ORCA_INSTALLED, JSON.stringify(installed))
  writeFileSync(ORCA_MODE, mode)
  rmSync(ORCA_LOG, { force: true })
}
orcaWorld()
const stubbed = {
  ...main,
  default: (orca: Parameters<typeof main.default>[0]) =>
    main.default(orca, CLI, STORE, ORCA, undefined, PYTHON),
}
const noOrca = {
  ...main,
  default: (orca: Parameters<typeof main.default>[0]) =>
    main.default(orca, CLI, STORE, null, undefined, PYTHON),
}
const BOARD_ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'send-board-')))
writeFileSync(join(STORE, 'registry.json'), JSON.stringify({ [BOARD_ROOT]: 'send' }))
writeFileSync(join(STORE, 'send.json'), '{}')
const FILE = join(STORE, 'send.json')

const WORKSPACES = [
  { id: 'focus', kind: 'folder', name: 'focus', path: BOARD_ROOT, branch: null, hostId: 'local' },
  {
    id: 'remote',
    kind: 'worktree',
    name: 'remote',
    path: '/srv/remote',
    branch: 'b',
    hostId: 'ssh:box',
  },
  {
    id: 'repo',
    kind: 'worktree',
    name: 'site-backend',
    path: '/w/site-backend',
    branch: 'b',
    hostId: 'local',
  },
]
/** What the mock Orca answers; a test changes it between calls, as Orca would change. */
type World = {
  focus: string
  agents: Record<
    string,
    {
      terminalId: string | null
      title: string | null
      agent: string | null
      state: string
      stateStartedAt: number
      sessionId?: string | null
    }[]
  >
}
const world = (): World => ({
  focus: 'focus',
  agents: {
    focus: [
      {
        terminalId: 't-idle',
        title: 'Reviewing',
        agent: 'claude',
        state: 'done',
        stateStartedAt: 0,
        sessionId: 'resume-idle',
      },
      { terminalId: 't-busy', title: 'Busy', agent: 'claude', state: 'working', stateStartedAt: 0 },
    ],
    repo: [
      {
        terminalId: 't-repo',
        title: 'Repo agent',
        agent: 'claude',
        state: 'done',
        stateStartedAt: 0,
      },
    ],
    remote: [
      {
        terminalId: 't-remote',
        title: 'Remote',
        agent: 'claude',
        state: 'done',
        stateStartedAt: 0,
      },
    ],
  },
})
const GRANTED = ['storage:own', 'workspace:write', 'workspace:read', 'agent:launch', 'agent:read']
function host(
  w: World = world(),
  capabilities: string[] = GRANTED,
  workspaces: readonly unknown[] = WORKSPACES,
) {
  return mockHost({
    capabilities,
    results: {
      'workspace.readContext': () => ({
        workspaceId: w.focus,
        branch: '',
        displayName: w.focus,
        terminals: [{ id: 't-shell', title: 'zsh' }, { id: 't-idle' }, { id: 't-busy' }],
      }),
      'workspace.list': () => ({ workspaces, truncated: false }),
      'agents.list': (p: { workspaceId: string }) => ({ agents: w.agents[p.workspaceId] ?? [] }),
      'agent.launch': () => ({ terminalId: 't-new' }),
      'terminal.focus': () => ({ focused: true }),
    },
  })
}
/** Waits for the tab renames a send started after its answer: none of their processes outlives it. */
async function renamed(): Promise<void> {
  while (main.RENAMES.size) await Promise.all(main.RENAMES)
}
/** A worker that has resolved the board (as a page's kanban.list does first). Its deactivate waits
 * for the renames first, so no stand-in runs on into the next test. */
async function worker(h = host(), plugin = stubbed) {
  const w = await mountWorker(plugin, { host: h })
  const list: any = await w.request('kanban.list', { root: BOARD_ROOT })
  assert.equal(list.board.file, FILE)
  const unmount = w.deactivate.bind(w)
  return Object.assign(w, { deactivate: async () => (await renamed(), await unmount()) })
}
// The tests' store is not the default one, so the prompt names it.
// The prompt names the launcher the worker writes in the store, never the plugin's own CLI path.
const PROMPT = buildPrompt('web-96', 'send', launcherPath(STORE), STORE)
const send = (
  w: Awaited<ReturnType<typeof worker>>,
  target: unknown,
  extra: Record<string, unknown> = {},
) =>
  w.request('kanban.send', { id: 'web-96', board: FILE, prompt: PROMPT, target, ...extra } as any)

test('the preview builds the prompt from the card the worker reads, and offers only the focused workspace', async () => {
  const h = host()
  const w = await worker(h)
  const out: any = await w.request('kanban.sendPreview', { id: 'web-96', board: FILE })
  assert.equal(
    out.prompt,
    `Board card web-96: first run KANBAN_HOME=${STORE} ${STORE}/bin/kanban prime and follow it, then KANBAN_HOME=${STORE} ${STORE}/bin/kanban --board send show web-96 for the details. Keep the card in progress while we go back and forth. When the work is done and only my check is left, note what you did and how you tested it, then move the card to review.`,
  )
  assert.equal(out.prompt.includes('touch'), false)
  assert.deepEqual(
    out.targets.map((t: any) => t.key),
    ['new:claude:focus'],
  )
  // Only the focused workspace is asked for its agents.
  assert.deepEqual(h.callsOf('agents.list'), [{ workspaceId: 'focus' }])
  assert.deepEqual(h.refusals, [])
  await w.deactivate()
})

test('send launches a new agent with the prompt, and Show reaches its terminal', async () => {
  const h = host()
  const w = await worker(h)
  const two: any = await send(
    w,
    { kind: 'new', workspaceId: 'focus', agent: 'claude' },
    { surface: 'terminal' },
  )
  assert.equal(two.terminalId, 't-new')
  assert.deepEqual(h.callsOf('agent.launch'), [
    { workspaceId: 'focus', agent: 'claude', prompt: PROMPT },
  ])
  assert.deepEqual(await w.request('kanban.showAgent', { terminalId: 't-new' }), { focused: true })
  assert.deepEqual(h.refusals, [])
  await w.deactivate()
})

test('the worker never sends to a target Orca does not list in the focused workspace', async () => {
  orcaWorld(CHATS)
  const state = world()
  const h = host(state)
  const w = await worker(h)
  // A running terminal agent (idle, busy or in another workspace), an unknown id, another workspace,
  // a forged kind: each refused, at send time, from Orca's list.
  for (const target of [
    { kind: 'agent', terminalId: 't-idle' },
    { kind: 'agent', terminalId: 't-busy' },
    { kind: 'agent', terminalId: 't-repo' },
    { kind: 'agent', terminalId: 't-nobody' },
    { kind: 'new', workspaceId: 'repo', agent: 'claude' },
    { kind: 'new', workspaceId: 'remote', agent: 'claude' },
    { kind: 'shell', command: 'rm -rf /' },
  ]) {
    await assert.rejects(
      () => send(w, target),
      /Nothing was sent: pick again from the refreshed list/,
    )
  }
  // Orca's focus moved to another workspace: the one previewed is no longer offered.
  state.focus = 'repo'
  await assert.rejects(
    () => send(w, { kind: 'new', workspaceId: 'focus', agent: 'claude' }),
    /not the one in focus/,
  )
  // A remote workspace in focus offers nothing.
  state.focus = 'remote'
  assert.deepEqual(
    ((await w.request('kanban.sendPreview', { id: 'web-96', board: FILE })) as any).targets,
    [],
  )
  assert.deepEqual(h.callsOf('agent.launch'), [])
  assert.deepEqual(
    orcaCalls().filter((c) => c[1] === 'send' || c[1] === 'launch'),
    [],
  )
  await assert.rejects(
    () => w.request('kanban.showAgent', { terminalId: 't-idle' }),
    /Only an agent a card was sent to/,
  )
  orcaWorld()
  await w.deactivate()
})

test('send refuses a changed prompt, a board the worker did not resolve, an unknown card and a bad id', async () => {
  const h = host()
  const w = await worker(h)
  const t = { kind: 'new', workspaceId: 'focus', agent: 'claude' }
  await assert.rejects(
    () => send(w, t, { prompt: 'echo hi', surface: 'chat' }),
    /changed since the preview/,
  )
  await assert.rejects(() => send(w, t, { board: '/tmp/other.json' }), /Unknown board/)
  await assert.rejects(() => send(w, t, { id: 'web-1' }), /no card web-1/)
  await assert.rejects(() => send(w, t, { id: '--json' }), /Invalid card id/)
  assert.deepEqual(h.callsOf('agent.launch'), [])
  await w.deactivate()
})

test('targets follow the grants: chats need agent:read and agent:launch, a new agent agent:launch, the note agent:read', async () => {
  orcaWorld(CHATS)
  const base = ['storage:own', 'workspace:write', 'workspace:read']
  const preview = async (caps: string[]) => {
    const h = host(world(), [...base, ...caps])
    const w = await worker(h)
    const out: any = await w.request('kanban.sendPreview', { id: 'web-96', board: FILE })
    return { h, w, out, keys: out.targets.map((t: any) => t.key) }
  }
  // agent:launch alone: a new agent, no chats, no agents read.
  const launch = await preview(['agent:launch'])
  assert.deepEqual(launch.keys, ['new:claude:focus'])
  assert.equal(launch.out.terminalsRunning, false)
  await assert.rejects(
    () => send(launch.w, { kind: 'chat', sessionId: sid(1) }),
    /Nothing was sent/,
  )
  assert.deepEqual(launch.h.callsOf('agents.list'), [])
  // Only the installed agents are read from Orca's CLI: no chat.
  assert.deepEqual(
    orcaCalls().filter((c) => c[1] !== 'installed'),
    [],
  )
  assert.deepEqual(launch.h.refusals, [])
  await launch.w.deactivate()
  // agent:read alone: no target at all (nothing can be prompted or started), only the note.
  const read = await preview(['agent:read'])
  assert.deepEqual(read.keys, [])
  assert.equal(read.out.terminalsRunning, true)
  orcaWorld(CHATS)
  await assert.rejects(() => send(read.w, { kind: 'chat', sessionId: sid(1) }), /Nothing was sent/)
  assert.deepEqual(orcaCalls(), [])
  assert.deepEqual(read.h.refusals, [])
  await read.w.deactivate()
  // Both: the chats, then the new agent.
  const both = await preview(['agent:read', 'agent:launch'])
  assert.deepEqual(both.keys, [`chat:${sid(2)}`, `chat:${sid(1)}`, 'new:claude:focus'])
  assert.deepEqual(both.h.refusals, [])
  await both.w.deactivate()
  orcaWorld()
})

test('a send reads no terminal agents from the host: only the preview does', async () => {
  orcaWorld(CHATS)
  const before = main.SEND_COOLDOWN.ms
  main.SEND_COOLDOWN.ms = 0
  const h = host()
  const w = await worker(h)
  try {
    await w.request('kanban.sendPreview', { id: 'web-96', board: FILE })
    assert.equal(h.callsOf('agents.list').length, 1)
    await send(w, { kind: 'chat', sessionId: sid(1) })
    await send(w, { kind: 'new', workspaceId: 'focus', agent: 'claude' }, { surface: 'terminal' })
    assert.equal(h.callsOf('agents.list').length, 1)
  } finally {
    main.SEND_COOLDOWN.ms = before
    orcaWorld()
    await w.deactivate()
  }
})

test('the preview says when a terminal agent runs in the focused workspace, in any state, and only then', async () => {
  orcaWorld()
  const state = world()
  const h = host(state)
  const w = await worker(h)
  const running = async () =>
    ((await w.request('kanban.sendPreview', { id: 'web-96', board: FILE })) as any).terminalsRunning
  const only = (a: World['agents'][string][number]) => (state.agents.focus = [a])
  const agent = (st: string, id: string | null = 't-1') => ({
    terminalId: id,
    title: 'Agent',
    agent: 'claude',
    state: st,
    stateStartedAt: 0,
  })
  // Idle and working agents are both there.
  assert.equal(await running(), true)
  for (const st of ['done', 'working', 'waiting', 'blocked']) {
    only(agent(st))
    assert.equal(await running(), true, st)
  }
  // No terminal agents, an agent row with no terminal, or an agent only in another workspace.
  state.agents.focus = []
  assert.equal(await running(), false)
  only(agent('done', null))
  assert.equal(await running(), false)
  state.agents.focus = []
  state.agents.repo = [agent('done', 't-repo')]
  assert.equal(await running(), false)
  // The note never makes an agent a target.
  state.agents.focus = [agent('done')]
  const out: any = await w.request('kanban.sendPreview', { id: 'web-96', board: FILE })
  assert.deepEqual(
    out.targets.map((t: any) => t.key),
    ['new:claude:focus'],
  )
  assert.deepEqual(h.refusals, [])
  await w.deactivate()
})

/** Waits until `done()` holds, polling every few ms; fails with `what` after `limitMs`. */
async function waitFor(done: () => boolean, what: string, limitMs = 10_000): Promise<void> {
  const end = Date.now() + limitMs
  while (!done()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 5))
  }
}

test('one send per target at a time, then a cooldown; another target is not held up', async () => {
  orcaWorld(CHATS)
  const before = { ...main.SEND_COOLDOWN }
  let clock = 0
  main.SEND_COOLDOWN.now = () => clock
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const h = mockHost({
    capabilities: GRANTED,
    results: {
      'workspace.readContext': () => ({
        workspaceId: 'focus',
        branch: '',
        displayName: 'focus',
        terminals: [],
      }),
      'workspace.list': () => ({ workspaces: WORKSPACES, truncated: false }),
      'agents.list': () => ({ agents: world().agents.focus }),
      'agent.launch': async () => (await gate, { terminalId: 't-new' }),
    },
  })
  const w = await worker(h)
  const fresh = { kind: 'new', workspaceId: 'focus', agent: 'claude' }
  try {
    const first = send(w, fresh, { surface: 'terminal' })
    // The first send launches only once its target is held.
    await waitFor(() => h.callsOf('agent.launch').length === 1, 'the first send to launch')
    // While the first is in flight, and during the cooldown after it: refused, nothing launched.
    await assert.rejects(
      () => send(w, fresh, { surface: 'terminal' }),
      /A card just went to New Claude agent in .*Nothing was sent: wait a few seconds/,
    )
    release()
    await first
    // A chat is another target.
    await send(w, { kind: 'chat', sessionId: sid(1) })
    await assert.rejects(() => send(w, fresh, { surface: 'terminal' }), /A card just went to/)
    await assert.rejects(
      () => send(w, { kind: 'chat', sessionId: sid(1) }),
      /A card just went to Chat 1/,
    )
    assert.equal(h.callsOf('agent.launch').length, 1)
    assert.equal(orcaSends().length, 1)
    clock += main.SEND_COOLDOWN.ms
    await send(w, fresh, { surface: 'terminal' })
    assert.equal(h.callsOf('agent.launch').length, 2)
  } finally {
    Object.assign(main.SEND_COOLDOWN, before)
    await w.deactivate()
  }
})

// Chats, as `orca agent list --json` lists them: session ids are UUIDs.
const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const chat = (n: number, extra: Partial<CliAgent> = {}): CliAgent => ({
  orcaSessionId: sid(n),
  kind: 'chat',
  state: 'done',
  worktreeId: 'focus',
  hostId: 'local',
  title: `Chat ${n}`,
  agent: 'claude',
  updatedAt: n,
  ...extra,
})
const CHATS = [
  chat(1),
  chat(2, { state: 'working', title: 'Working chat' }),
  chat(3, { state: 'blocked' }),
  chat(4, { state: 'waiting' }),
  chat(5, { worktreeId: 'repo' }),
  chat(6, { hostId: 'ssh:box' }),
  chat(7, { orcaSessionId: '-x; not a session' }),
  { ...chat(8), kind: 'terminal', orcaSessionId: null },
]

test("chat targets: the focused workspace's chats, idle or working, newest first; never blocked, waiting, elsewhere or remote", () => {
  const f = ws('focus', '/w/focus')
  assert.deepEqual(
    chatTargetsIn(f, CHATS).map((t) => [t.key, t.kind === 'chat' && t.state, t.label]),
    [
      [`chat:${sid(2)}`, 'working', 'Working chat'],
      [`chat:${sid(1)}`, 'idle', 'Chat 1'],
    ],
  )
  // Chats come first, then a new agent.
  assert.deepEqual(
    targetsIn(f, true, CHATS).map((t) => t.kind),
    ['chat', 'chat', 'new'],
  )
})

test("the agent list is read only in the Orca CLI's JSON shape", () => {
  assert.equal(
    parseAgentList(JSON.stringify({ ok: true, result: { agents: [chat(1)] } }))[0].orcaSessionId,
    sid(1),
  )
  assert.throws(() => parseAgentList('not json'), /did not answer JSON/)
  assert.throws(
    () => parseAgentList(JSON.stringify({ ok: false, error: { message: 'down' } })),
    /down/,
  )
  assert.throws(() => parseAgentList(JSON.stringify({ ok: true, result: {} })), /no agents list/)
})

test("the installed agents are read in the Orca CLI's JSON shape, Orca's default first", () => {
  const answer = (agents: unknown) => JSON.stringify({ ok: true, result: { agents } })
  assert.deepEqual(
    parseInstalled(
      answer([
        { id: 'claude', name: 'Claude', default: false },
        { id: 'codex', name: 'Codex', default: true },
        { id: 'gemini' },
        { id: 'claude', name: 'Claude again' },
        { id: '--json', name: 'Flag' },
        { id: 'a b', name: 'Space' },
        { name: 'No id' },
        null,
        'qwen-code',
      ]),
    ),
    [
      { id: 'codex', name: 'Codex' },
      { id: 'claude', name: 'Claude' },
      { id: 'gemini', name: 'gemini' },
    ],
  )
  assert.deepEqual(parseInstalled(answer([])), [])
  assert.throws(() => parseInstalled('not json'), /did not answer JSON/)
  assert.throws(
    () => parseInstalled(JSON.stringify({ ok: false, error: { message: 'down' } })),
    /down/,
  )
  assert.throws(() => parseInstalled(JSON.stringify({ ok: true, result: {} })), /no agents list/)
})

test("Orca's CLI is found where Orca installs it, never on the PATH and never the screen reader", () => {
  const all = () => true
  assert.equal(
    findOrcaCli({ ORCA_CLI_COMMAND: '/opt/orca/bin/orca' }, '/home/me', 'linux', all),
    '/opt/orca/bin/orca',
  )
  assert.equal(
    findOrcaCli({ ORCA_CLI_BIN_DIR: '/opt/shim' }, '/home/me', 'linux', all),
    '/opt/shim/orca',
  )
  assert.equal(
    findOrcaCli({ ORCA_USER_DATA_PATH: '/data/orca' }, '/home/me', 'linux', all),
    '/data/orca/linux-orca-cli-shim/orca',
  )
  assert.equal(
    findOrcaCli({}, '/home/me', 'linux', all),
    '/home/me/.config/orca/linux-orca-cli-shim/orca',
  )
  assert.equal(
    findOrcaCli(
      { ORCA_CLI_COMMAND: '/usr/bin/orca' },
      '/home/me',
      'linux',
      (p) => p === '/usr/bin/orca',
    ),
    null,
  )
  assert.equal(
    findOrcaCli(
      { ORCA_CLI_COMMAND: 'orca', PATH: '/usr/bin' },
      '/home/me',
      'linux',
      (p) => p === 'orca',
    ),
    null,
  )
  assert.equal(findOrcaCli({}, '/home/me', 'darwin', all), null)
  assert.equal(
    findOrcaCli({}, '/home/me', 'linux', () => false),
    null,
  )
})

test("the preview offers the focused workspace's chats first; a chat send goes through Orca's CLI with the worker's prompt only", async () => {
  orcaWorld(CHATS)
  const h = host()
  const w = await worker(h)
  const out: any = await w.request('kanban.sendPreview', { id: 'web-96', board: FILE })
  assert.deepEqual(
    out.targets.map((t: any) => t.key),
    [`chat:${sid(2)}`, `chat:${sid(1)}`, 'new:claude:focus'],
  )
  assert.deepEqual(orcaCalls().sort(), [
    ['agent', 'installed', '--json'],
    ['agent', 'list', '--json'],
  ])
  const one: any = await send(w, { kind: 'chat', sessionId: sid(1) })
  assert.equal(one.terminalId, null)
  assert.equal(one.target.state, 'idle')
  // A working chat takes it too: the CLI queues it behind the turn (never --now).
  const two: any = await send(w, { kind: 'chat', sessionId: sid(2) })
  assert.equal(two.target.state, 'working')
  assert.deepEqual(orcaSends(), [
    ['agent', 'send', '--id', `orca_session_id:${sid(1)}`, '--text', PROMPT, '--json'],
    ['agent', 'send', '--id', `orca_session_id:${sid(2)}`, '--text', PROMPT, '--json'],
  ])
  assert.ok(!orcaCalls().flat().includes('--now'))
  // The list is read again at each send.
  assert.equal(orcaCalls().filter((a) => a[1] === 'list').length, 3)
  await assert.rejects(
    () => w.request('kanban.showAgent', { terminalId: sid(1) }),
    /Only an agent a card was sent to/,
  )
  await w.deactivate()
})

test('a chat that is blocked, waiting, elsewhere, remote, unknown, gone or blocked since the preview is never sent to', async () => {
  orcaWorld(CHATS)
  const w = await worker()
  for (const n of [3, 4, 5, 6, 99]) {
    await assert.rejects(
      () => send(w, { kind: 'chat', sessionId: sid(n) }),
      /That chat is not one in .*focus that is idle or working now\. Nothing was sent/,
    )
  }
  await assert.rejects(
    () => send(w, { kind: 'chat', sessionId: 'not-a-session' }),
    /Nothing was sent/,
  )
  // Previewed idle, then gone; previewed working, then blocked.
  await w.request('kanban.sendPreview', { id: 'web-96', board: FILE })
  orcaWorld([chat(2, { state: 'blocked' })])
  await assert.rejects(() => send(w, { kind: 'chat', sessionId: sid(1) }), /Nothing was sent/)
  await assert.rejects(() => send(w, { kind: 'chat', sessionId: sid(2) }), /Nothing was sent/)
  // Idle again, but Orca's focus moved to another workspace.
  orcaWorld(CHATS)
  const state = world()
  state.focus = 'repo'
  const moved = await worker(host(state))
  await assert.rejects(
    () => send(moved, { kind: 'chat', sessionId: sid(1) }),
    /not one in site-backend that is idle or working now/,
  )
  assert.deepEqual(orcaSends(), [])
  await w.deactivate()
  await moved.deactivate()
})

test("without Orca's CLI, or when it fails, the preview has no chats and a chat send says why; a refused send says so", async () => {
  orcaWorld(CHATS)
  const none = await worker(host(), noOrca)
  const out: any = await none.request('kanban.sendPreview', { id: 'web-96', board: FILE })
  assert.deepEqual(
    out.targets.map((t: any) => t.key),
    ['new:claude:focus'],
  )
  await assert.rejects(
    () => send(none, { kind: 'chat', sessionId: sid(1) }),
    /The chats in .*focus could not be read: Orca's command-line tool was not found, so its chats cannot be reached\. Nothing was sent/,
  )
  await none.deactivate()
  orcaWorld(CHATS, 'fail-list')
  const down = await worker()
  assert.deepEqual(
    ((await down.request('kanban.sendPreview', { id: 'web-96', board: FILE })) as any).targets.map(
      (t: any) => t.key,
    ),
    ['new:claude:focus'],
  )
  await assert.rejects(
    () => send(down, { kind: 'chat', sessionId: sid(1) }),
    /could not be read: orca agent list failed: the Orca runtime is not reachable\. Nothing was sent/,
  )
  await down.deactivate()
  orcaWorld(CHATS, 'fail-send')
  const refused = await worker()
  await assert.rejects(
    () => send(refused, { kind: 'chat', sessionId: sid(1) }),
    /orca agent send failed: that chat is closed/,
  )
  assert.equal(orcaSends().length, 1)
  await refused.deactivate()
  orcaWorld()
})

test('a chat takes one send at a time, then a cooldown', async () => {
  const before = { ...main.SEND_COOLDOWN }
  let clock = 0
  main.SEND_COOLDOWN.now = () => clock
  orcaWorld(CHATS)
  const w = await worker()
  try {
    await send(w, { kind: 'chat', sessionId: sid(1) })
    await assert.rejects(
      () => send(w, { kind: 'chat', sessionId: sid(1) }),
      /A card just went to Chat 1 in .*Nothing was sent/,
    )
    // Another chat is another target.
    await send(w, { kind: 'chat', sessionId: sid(2) })
    assert.equal(orcaSends().length, 2)
    clock += main.SEND_COOLDOWN.ms
    await send(w, { kind: 'chat', sessionId: sid(1) })
    assert.equal(orcaSends().length, 3)
  } finally {
    Object.assign(main.SEND_COOLDOWN, before)
    orcaWorld()
    await w.deactivate()
  }
})

test('chats with real Orca session ids and workspace ids: UUIDs and claude_ ids, folder and repo::path workspaces', () => {
  // Shapes as `orca agent list --json` and the host API's workspace.list give them.
  const folderWs: Ws = {
    id: 'folder:21812276-d96a-4b88-b124-89b7a4f4e407',
    name: 'studio workspace',
    path: '/home/me/code/studio',
  }
  const repoWs: Ws = {
    id: '9e0ae9f1-65eb-42c2-aebe-1766e1f5e39b::/home/me/code/studio/pantry/pantry-workspace',
    name: 'master',
    path: '/home/me/code/studio/pantry/pantry-workspace',
  }
  const chats = [
    chat(1, {
      orcaSessionId: 'c286301f-7c58-414f-90cf-dda62d8d86b8',
      worktreeId: 'folder:21812276-d96a-4b88-b124-89b7a4f4e407',
    }),
    chat(2, {
      orcaSessionId: 'claude_5f0e2c1a_9b3d_4e7f_8a21_0c6d9e4b7f13',
      worktreeId: 'folder:21812276-d96a-4b88-b124-89b7a4f4e407',
    }),
    chat(3, {
      orcaSessionId: 'claude_1a2b3c4d_5e6f_4a1b_9c8d_7e6f5a4b3c2d',
      worktreeId:
        '9e0ae9f1-65eb-42c2-aebe-1766e1f5e39b::/home/me/code/studio/pantry/pantry-workspace',
    }),
    chat(4, {
      orcaSessionId: '7d6cd760-7ac5-44bc-9ffb-83cbd03a840c',
      worktreeId:
        '2cadb390-99a4-4d30-9b0c-13b30c7786ce::/home/me/code/studio/red/redstone-workspace',
    }),
    chat(5, { orcaSessionId: '--now', worktreeId: 'folder:21812276-d96a-4b88-b124-89b7a4f4e407' }),
    chat(6, { orcaSessionId: 'a b', worktreeId: 'folder:21812276-d96a-4b88-b124-89b7a4f4e407' }),
  ]
  assert.deepEqual(
    chatTargetsIn(folderWs, chats).map((t) => t.kind === 'chat' && t.sessionId),
    ['claude_5f0e2c1a_9b3d_4e7f_8a21_0c6d9e4b7f13', 'c286301f-7c58-414f-90cf-dda62d8d86b8'],
  )
  assert.deepEqual(
    chatTargetsIn(repoWs, chats).map((t) => t.kind === 'chat' && t.sessionId),
    ['claude_1a2b3c4d_5e6f_4a1b_9c8d_7e6f5a4b3c2d'],
  )
  // The same worktree under another id form matches by its path; another path never does.
  assert.equal(
    inWorkspace(
      '9e0ae9f1-65eb-42c2-aebe-1766e1f5e39b::/home/me/code/studio/pantry/pantry-workspace/',
      { ...repoWs, id: 'other-form' },
    ),
    true,
  )
  assert.equal(
    inWorkspace(
      '9e0ae9f1-65eb-42c2-aebe-1766e1f5e39b::/home/me/code/studio/pantry/pantry-workspace-old',
      repoWs,
    ),
    false,
  )
  assert.equal(inWorkspace('folder:00000000-0000-4000-8000-000000000000', folderWs), false)
  assert.equal(inWorkspace(null, folderWs), false)
})

test('the prompt names a store other than the default as KANBAN_HOME, an absolute path', () => {
  assert.equal(
    buildPrompt('web-96', 'projects', '~/x/kanban', '/srv/boards'),
    'Board card web-96: first run KANBAN_HOME=/srv/boards ~/x/kanban prime and follow it, then KANBAN_HOME=/srv/boards ~/x/kanban --board projects show web-96 for the details. Keep the card in progress while we go back and forth. When the work is done and only my check is left, note what you did and how you tested it, then move the card to review.',
  )
  assert.throws(() => buildPrompt('web-96', 'projects', '~/x/kanban', 'boards'), /absolute path/)
  assert.throws(
    () => buildPrompt('web-96', 'projects', '~/x/kanban', '/srv/my boards'),
    /absolute path/,
  )
})

test('a send that times out after it started says the card may have been sent, and the gate stays shut for the cooldown', async () => {
  const before = { ...main.ORCA_TIMEOUTS }
  main.ORCA_TIMEOUTS.sendMs = 300
  orcaWorld(CHATS, 'hang-send')
  const w = await worker()
  try {
    await assert.rejects(
      () => send(w, { kind: 'chat', sessionId: sid(1) }),
      /Chat 1 in .* did not answer in time: the card may have been sent\. Look there before sending it again\./,
    )
    await assert.rejects(
      () => send(w, { kind: 'chat', sessionId: sid(1) }),
      /A card just went to Chat 1/,
    )
  } finally {
    Object.assign(main.ORCA_TIMEOUTS, before)
    orcaWorld()
    await w.deactivate()
  }
  // A terminal launch whose host call times out reads the same.
  const h = mockHost({
    capabilities: GRANTED,
    results: {
      'workspace.readContext': () => ({
        workspaceId: 'focus',
        branch: '',
        displayName: 'focus',
        terminals: [],
      }),
      'workspace.list': () => ({ workspaces: WORKSPACES, truncated: false }),
      'agents.list': () => ({ agents: world().agents.focus }),
      'agent.launch': () => {
        throw Object.assign(new Error('timed out'), { code: 'timeout', retryable: true })
      },
    },
  })
  const t = await worker(h)
  const fresh = { kind: 'new', workspaceId: 'focus', agent: 'claude' }
  await assert.rejects(
    () => send(t, fresh, { surface: 'terminal' }),
    /New Claude agent in .* did not answer in time: the card may have been sent/,
  )
  await assert.rejects(
    () => send(t, fresh, { surface: 'terminal' }),
    /A card just went to New Claude agent/,
  )
  await t.deactivate()
})

// A new agent: a chat through Orca's CLI by default, or the host's terminal launch (Chat | CLI).
// A git worktree workspace as the host names it: `identity:<key>`.
const FID = 'identity:wt2:local:00000000-0000-4000-8000-0000000000aa'
const NEW = { kind: 'new', workspaceId: FID, agent: 'claude' }
/** A host whose focused workspace is `id`, with no agents. */
const hostAt = (id = FID) =>
  host({ focus: id, agents: {} }, GRANTED, [
    { id, kind: 'worktree', name: 'focus', path: '/w/focus', branch: 'b', hostId: 'local' },
  ])
const launches = () => orcaCalls().filter((a) => a[1] === 'launch')

test('the remembered surface is chat until a pick is saved, and the preview returns the pick', async () => {
  const h = hostAt()
  const w = await worker(h)
  const preview = async () =>
    ((await w.request('kanban.sendPreview', { id: 'web-96', board: FILE })) as any).surface
  assert.equal(await preview(), 'chat')
  assert.deepEqual(await w.request('kanban.setSurface', { surface: 'terminal' }), {
    surface: 'terminal',
  })
  assert.equal(h.data().storage[main.SURFACE_KEY], 'terminal')
  assert.equal(await preview(), 'terminal')
  await w.request('kanban.setSurface', { surface: 'chat' })
  assert.equal(await preview(), 'chat')
  assert.deepEqual(h.refusals, [])
  await w.deactivate()
  // An unrecognised stored value reads as chat.
  const odd = mockHost({
    capabilities: GRANTED,
    storage: { [main.SURFACE_KEY]: 'tab' },
    results: {
      'workspace.readContext': () => ({
        workspaceId: 'focus',
        branch: '',
        displayName: 'f',
        terminals: [],
      }),
      'workspace.list': () => ({ workspaces: WORKSPACES, truncated: false }),
      'agents.list': () => ({ agents: [] }),
    },
  })
  const o = await worker(odd)
  assert.equal(
    ((await o.request('kanban.sendPreview', { id: 'web-96', board: FILE })) as any).surface,
    'chat',
  )
  await o.deactivate()
})

test('an invalid surface is refused when saved and when sent for a new agent', async () => {
  orcaWorld()
  const h = hostAt()
  const w = await worker(h)
  for (const surface of ['tab', '', null, undefined, 1, 'CHAT', { x: 1 }])
    await assert.rejects(
      () => w.request('kanban.setSurface', { surface } as any),
      /surface must be chat or terminal/,
    )
  assert.equal(h.data().storage[main.SURFACE_KEY], undefined)
  for (const surface of ['tab', '', null, undefined, 1])
    await assert.rejects(
      () => send(w, NEW, { surface }),
      /Say whether the new agent starts as a chat or in a terminal\. Nothing was sent/,
    )
  assert.deepEqual(launches(), [])
  assert.deepEqual(h.callsOf('agent.launch'), [])
  // The stored pick does not stand in for the page's: terminal is stored, nothing is sent without one.
  await w.request('kanban.setSurface', { surface: 'terminal' })
  await assert.rejects(() => send(w, NEW), /Say whether/)
  assert.deepEqual(h.callsOf('agent.launch'), [])
  await w.deactivate()
})

test('a chat launch runs Orca CLI with exactly the expected arguments and no host launch', async () => {
  orcaWorld()
  const h = hostAt()
  const w = await worker(h)
  // The stored pick is terminal; the surface the page sent is what runs.
  await w.request('kanban.setSurface', { surface: 'terminal' })
  const out: any = await send(w, NEW, { surface: 'chat' })
  assert.deepEqual(launches(), [
    [
      'agent',
      'launch',
      '--agent',
      'claude',
      '--worktree',
      `${FID}`,
      '--surface',
      'chat',
      '--prompt',
      PROMPT,
      '--json',
    ],
  ])
  assert.equal(launches()[0].includes('--focus'), false)
  assert.deepEqual(h.callsOf('agent.launch'), [])
  assert.equal(out.terminalId, null)
  assert.deepEqual(out.started, {
    surface: 'chat',
    why: null,
    delivery: 'delivered',
    warning: null,
  })
  assert.equal(out.target.kind, 'new')
  assert.deepEqual(h.refusals, [])
  await w.deactivate()
})

test('the CLI choice launches through the host as before, whatever is stored', async () => {
  orcaWorld()
  const h = hostAt()
  const w = await worker(h)
  const out: any = await send(w, NEW, { surface: 'terminal' })
  assert.deepEqual(h.callsOf('agent.launch'), [
    { workspaceId: FID, agent: 'claude', prompt: PROMPT },
  ])
  assert.deepEqual(launches(), [])
  assert.equal(out.terminalId, 't-new')
  assert.deepEqual(out.started, {
    surface: 'terminal',
    why: null,
    delivery: 'pending',
    warning: null,
  })
  assert.deepEqual(await w.request('kanban.showAgent', { terminalId: 't-new' }), { focused: true })
  await w.deactivate()
})

test('a new agent is any agent Orca has installed, its default first; the one started is picked first next time', async () => {
  const before = main.SEND_COOLDOWN.ms
  main.SEND_COOLDOWN.ms = 0
  orcaWorld([], '', [
    { id: 'claude', name: 'Claude', default: false },
    { id: 'codex', name: 'Codex', default: true },
  ])
  cliWorld()
  const h = hostAt()
  const w = await worker(h)
  try {
    const first: any = await w.request('kanban.sendPreview', { id: 'web-96', board: FILE })
    assert.deepEqual(
      first.targets.map((t: any) => [t.key, t.label, t.agent, t.agentName]),
      [
        [`new:codex:${FID}`, 'New Codex agent', 'codex', 'Codex'],
        [`new:claude:${FID}`, 'New Claude agent', 'claude', 'Claude'],
      ],
    )
    assert.equal(first.agent, null)
    const codex = { kind: 'new', workspaceId: FID, agent: 'codex' }
    const out: any = await send(w, codex, { surface: 'terminal' })
    assert.equal(out.target.key, `new:codex:${FID}`)
    assert.deepEqual(h.callsOf('agent.launch'), [
      { workspaceId: FID, agent: 'codex', prompt: PROMPT },
    ])
    // The card records the session with the agent it started.
    assert.ok(links().at(-1)?.join(' ').includes('--agent codex'))
    assert.equal(h.data().storage[main.AGENT_KEY], 'codex')
    await send(w, { ...codex, agent: 'claude' }, { surface: 'chat' })
    assert.deepEqual(launches().at(-1)?.slice(0, 4), ['agent', 'launch', '--agent', 'claude'])
    assert.equal(h.data().storage[main.AGENT_KEY], 'claude')
    const next: any = await w.request('kanban.sendPreview', { id: 'web-96', board: FILE })
    assert.equal(next.agent, 'claude')
    // An agent Orca does not list now is refused, and nothing starts.
    await assert.rejects(
      () => send(w, { ...codex, agent: 'gemini' }, { surface: 'terminal' }),
      /^Error: That agent is not one Orca lists as installed now\. Nothing was sent: pick again from the refreshed list\.$/,
    )
    assert.equal(h.callsOf('agent.launch').length, 1)
  } finally {
    main.SEND_COOLDOWN.ms = before
    orcaWorld()
    await w.deactivate()
  }
})

test('when Orca cannot list its installed agents, lists none, or its CLI is missing, the new agent is Claude', async () => {
  orcaWorld([], 'fail-installed')
  const w = await worker(hostAt())
  const out: any = await w.request('kanban.sendPreview', { id: 'web-96', board: FILE })
  assert.deepEqual(
    out.targets.map((t: any) => t.key),
    [`new:claude:${FID}`],
  )
  assert.ok(w.logs.some((l: string) => /installed agents: .*not reachable/.test(l)))
  // An empty list, or one with no usable id, is Claude too.
  for (const installed of [[], [{ id: '--json', name: 'Flag' }]]) {
    orcaWorld([], '', installed)
    const none: any = await w.request('kanban.sendPreview', { id: 'web-96', board: FILE })
    assert.deepEqual(
      none.targets.map((t: any) => t.key),
      [`new:claude:${FID}`],
    )
  }
  await w.deactivate()
  orcaWorld()
  const bare = await worker(hostAt(), noOrca)
  const none: any = await bare.request('kanban.sendPreview', { id: 'web-96', board: FILE })
  assert.deepEqual(
    none.targets.map((t: any) => t.key),
    [`new:claude:${FID}`],
  )
  await bare.deactivate()
})

test('a chat that Orca opened as a terminal is a sent card, with the reason and no Show', async () => {
  orcaWorld([], 'launch-terminal')
  const h = hostAt()
  const w = await worker(h)
  const out: any = await send(w, NEW, { surface: 'chat' })
  assert.equal(out.terminalId, null)
  assert.deepEqual(out.started, {
    surface: 'terminal',
    why: 'Chat is not available for Claude on this host',
    delivery: 'not-delivered',
    warning: 'The prompt was not typed.',
  })
  await assert.rejects(
    () => w.request('kanban.showAgent', { terminalId: 'term_1' }),
    /Only an agent a card was sent to/,
  )
  orcaWorld()
  await w.deactivate()
})

test('a launch Orca refused with an error code is a plain failure; an answer the worker cannot read may have started the agent', async () => {
  const before = main.SEND_COOLDOWN.ms
  main.SEND_COOLDOWN.ms = 0
  const h = hostAt()
  const w = await worker(h)
  try {
    const mayHave =
      /^Error: Orca could not tell whether New Claude agent in .* started: the card may have been sent\. Look there before sending it again\.$/
    for (const [mode, why] of [
      ['fail-launch', /orca agent launch failed: Orca cannot open Claude as a chat there/],
      // Exit 0, but the answer says nothing sure: the agent may be running.
      ['launch-notok', mayHave],
      ['launch-text', mayHave],
      ['launch-empty', mayHave],
      ['launch-unknown', mayHave],
      // The process ended by an exit code or a signal with no readable error.
      ['launch-crash', mayHave],
      ['launch-signal', mayHave],
    ] as const) {
      orcaWorld([], mode)
      await assert.rejects(() => send(w, NEW, { surface: 'chat' }), why)
      assert.equal(launches().length, 1)
    }
    assert.deepEqual(h.callsOf('agent.launch'), [])
  } finally {
    main.SEND_COOLDOWN.ms = before
    orcaWorld()
    await w.deactivate()
  }
})

test('a chat launch that times out says the card may have been sent, and the gate stays shut', async () => {
  const before = { ...main.ORCA_TIMEOUTS }
  main.ORCA_TIMEOUTS.launchMs = 300
  orcaWorld([], 'hang-launch')
  const w = await worker(hostAt())
  try {
    await assert.rejects(
      () => send(w, NEW, { surface: 'chat' }),
      /New Claude agent in .* did not answer in time: the card may have been sent\. Look there before sending it again\./,
    )
    await assert.rejects(
      () => send(w, NEW, { surface: 'chat' }),
      /A card just went to New Claude agent/,
    )
  } finally {
    Object.assign(main.ORCA_TIMEOUTS, before)
    orcaWorld()
    await w.deactivate()
  }
})

test('the launch helpers: selectors, arguments and the answer', () => {
  assert.equal(parseSurface('chat'), 'chat')
  assert.equal(parseSurface('terminal'), 'terminal')
  assert.equal(parseSurface('cli'), null)
  assert.equal(
    worktreeSelector('71f265e5-644d-409f-b987-49bd4813c783::/home/me/code/app'),
    'id:71f265e5-644d-409f-b987-49bd4813c783::/home/me/code/app',
  )
  // A Windows workspace id keeps its backslashes: `orca worktree show` answers it as it is.
  assert.equal(
    worktreeSelector('3bfb5153-ce06-483f-b92a-bcea9b9f4e56::C:\\Users\\me\\projects\\Home'),
    'id:3bfb5153-ce06-483f-b92a-bcea9b9f4e56::C:\\Users\\me\\projects\\Home',
  )
  // A drive path spelled with forward slashes (what a prompt shows) is a workspace id too.
  assert.equal(
    worktreeSelector('3bfb5153-ce06-483f-b92a-bcea9b9f4e56::C:/Users/me/projects/Home'),
    'id:3bfb5153-ce06-483f-b92a-bcea9b9f4e56::C:/Users/me/projects/Home',
  )
  assert.equal(
    worktreeSelector('folder:00000000-0000-4000-8000-000000000000'),
    'folder:00000000-0000-4000-8000-000000000000',
  )
  assert.equal(
    worktreeSelector('identity:wt2:local:e21795a9-221c-4ad0-b4f9-2e8fb60acde4'),
    'identity:wt2:local:e21795a9-221c-4ad0-b4f9-2e8fb60acde4',
  )
  // Any other form is refused before anything runs: active, current, a bare path, a bare id, a
  // control character, a prefix with nothing after it.
  for (const bad of [
    '',
    'focus',
    'active',
    'current',
    '/w/app',
    'identity:',
    'folder:',
    'id:x::/p',
    'a\nb',
    'x::rel',
    ' identity:k',
  ])
    assert.throws(() => worktreeSelector(bad), /cannot name workspace.*Nothing was sent/)
  assert.equal(
    chatLaunchArgs('identity:k', 'p', 'codex').join(' '),
    'agent launch --agent codex --worktree identity:k --surface chat --prompt p --json',
  )
  const ok = (outcome: unknown, detail?: unknown) =>
    JSON.stringify({ ok: true, result: { outcome, receipt: { detail } } })
  assert.deepEqual(parseLaunch(ok({ kind: 'structured', sessionId: 's-9', handle: 'h' }, 'x')), {
    started: { surface: 'chat', why: null, delivery: 'unconfirmed', warning: null },
    chat: 's-9',
    terminal: null,
  })
  assert.deepEqual(parseLaunch(ok({ kind: 'terminal', handle: 'term_9' }, 'no\nchat')), {
    started: { surface: 'terminal', why: 'no chat', delivery: 'unconfirmed', warning: null },
    chat: null,
    terminal: 'term_9',
  })
  // An outcome without its id names no session.
  assert.equal(parseLaunch(ok({ kind: 'structured' })).chat, null)
  assert.equal(parseLaunch(ok({ kind: 'terminal' })).terminal, null)
  assert.equal(parseLaunch(ok({ kind: 'terminal' })).started.why, 'Orca started it in a terminal')
  assert.throws(
    () => parseLaunch(JSON.stringify({ result: { outcome: { kind: 'structured' } } })),
    /did not say it started/,
  )
  assert.throws(() => parseLaunch('null'), /answered nothing/)
})

test('a workspace whose id has no selector form is refused before Orca runs, saying nothing was sent', async () => {
  orcaWorld()
  const h = hostAt('focus')
  const w = await worker(h)
  await assert.rejects(
    () => send(w, { kind: 'new', workspaceId: 'focus', agent: 'claude' }, { surface: 'chat' }),
    /cannot name workspace focus.*Nothing was sent/,
  )
  assert.deepEqual(launches(), [])
  assert.deepEqual(h.callsOf('agent.launch'), [])
  await w.deactivate()
})

test('a chat launch passes the selector forms Orca takes: identity, folder and repo id with a path', async () => {
  const before = main.SEND_COOLDOWN.ms
  main.SEND_COOLDOWN.ms = 0
  try {
    for (const [id, selector] of [
      [FID, FID],
      [
        'folder:00000000-0000-4000-8000-0000000000bb',
        'folder:00000000-0000-4000-8000-0000000000bb',
      ],
      [
        '71f265e5-644d-409f-b987-49bd4813c783::/w/focus',
        'id:71f265e5-644d-409f-b987-49bd4813c783::/w/focus',
      ],
    ]) {
      orcaWorld()
      const w = await worker(hostAt(id))
      await send(w, { kind: 'new', workspaceId: id, agent: 'claude' }, { surface: 'chat' })
      assert.equal(launches()[0][launches()[0].indexOf('--worktree') + 1], selector)
      await w.deactivate()
    }
  } finally {
    main.SEND_COOLDOWN.ms = before
  }
})

test('the prompt delivery Orca reports reaches the page: delivered, unconfirmed, not delivered, and none', async () => {
  const before = main.SEND_COOLDOWN.ms
  main.SEND_COOLDOWN.ms = 0
  const w = await worker(hostAt())
  try {
    const run = async (mode: string) => {
      orcaWorld([], mode)
      return ((await send(w, NEW, { surface: 'chat' })) as any).started
    }
    assert.equal((await run('')).delivery, 'delivered')
    // Orca's warning comes through on a delivered launch too.
    const warned = await run('launch-warn')
    assert.equal(warned.delivery, 'delivered')
    assert.equal(warned.warning, 'Setup scripts are still running.')
    assert.deepEqual(await run('launch-unconfirmed'), {
      surface: 'chat',
      why: null,
      delivery: 'unconfirmed',
      warning: null,
    })
    const lost = await run('launch-terminal')
    assert.equal(lost.delivery, 'not-delivered')
    assert.equal(lost.warning, 'The prompt was not typed.')
    // An answer without a prompt outcome is not confirmed either.
    assert.equal((await run('launch-noprompt')).delivery, 'unconfirmed')
  } finally {
    main.SEND_COOLDOWN.ms = before
    orcaWorld()
    await w.deactivate()
  }
  assert.deepEqual(
    parseLaunch(
      JSON.stringify({
        ok: true,
        result: { outcome: { kind: 'terminal' }, prompt: { outcome: 'handed-to-terminal' } },
      }),
    ).started,
    {
      surface: 'terminal',
      why: 'Orca started it in a terminal',
      delivery: 'delivered',
      warning: null,
    },
  )
})

test('a launch Orca could not settle says the card may have been sent, and is never retried', async () => {
  const before = main.SEND_COOLDOWN.ms
  main.SEND_COOLDOWN.ms = 0
  const w = await worker(hostAt())
  try {
    for (const mode of ['launch-unknown-op', 'launch-op-id']) {
      orcaWorld([], mode)
      await assert.rejects(
        () => send(w, NEW, { surface: 'chat' }),
        /Orca could not tell whether New Claude agent in .* started: the card may have been sent\. Look there before sending it again\./,
      )
      // One launch, no second try on its own.
      assert.equal(launches().length, 1)
    }
    // A plain refusal with no operation id stays a plain failure.
    orcaWorld([], 'fail-launch')
    await assert.rejects(
      () => send(w, NEW, { surface: 'chat' }),
      /orca agent launch failed: Orca cannot open/,
    )
  } finally {
    main.SEND_COOLDOWN.ms = before
    orcaWorld()
    await w.deactivate()
  }
})

test('a chat Orca refuses up front says to pick Terminal, and nothing was sent', async () => {
  const before = main.SEND_COOLDOWN.ms
  main.SEND_COOLDOWN.ms = 0
  orcaWorld([], 'launch-surface')
  const w = await worker(hostAt())
  await assert.rejects(
    () => send(w, NEW, { surface: 'chat' }),
    /^Error: Orca cannot open Claude as a chat here: Claude cannot open as a chat here\. Nothing was sent: pick Terminal under Open in\.$/,
  )
  // Without a reason of its own (only the code again) the message names none.
  await new Promise((r) => setTimeout(r, 0))
  orcaWorld([], 'launch-surface-bare')
  await assert.rejects(
    () => send(w, NEW, { surface: 'chat' }),
    /^Error: Orca cannot open Claude as a chat here\. Nothing was sent: pick Terminal under Open in\.$/,
  )
  // The message names the agent that was asked for.
  await new Promise((r) => setTimeout(r, 0))
  orcaWorld([], 'launch-surface-bare', [{ id: 'gemini', name: 'Gemini', default: true }])
  await assert.rejects(
    () => send(w, { ...NEW, agent: 'gemini' }, { surface: 'chat' }),
    /^Error: Orca cannot open Gemini as a chat here\. Nothing was sent/,
  )
  main.SEND_COOLDOWN.ms = before
  orcaWorld()
  await w.deactivate()
})

test("Orca's CLI runs with only the profile variable of the ORCA_* and ANTIGRAVITY_* ones", async () => {
  const given: Record<string, string> = {
    ORCA_USER_DATA_PATH: '/profile/orca',
    ORCA_ENVIRONMENT: 'remote',
    ORCA_PAIRING_CODE: 'orca://pair?x',
    ORCA_REMOTE_PAIRING: 'orca://pair?y',
    ORCA_AGENT_SESSION_ID: 'a',
    ORCA_AGENT_SESSION_SPAWN_TOKEN: 'b',
    ORCA_AGENT_SESSION_TOOL_TOKEN: 'c',
    ORCA_SHARED_TOOL_PROCESS_PROVIDER: 'antigravity',
    ORCA_TERMINAL_HANDLE: 'term_1',
    ORCA_APP_EXECUTABLE: '/opt/orca',
    ORCA_SOMETHING_NEW: 'x',
    ANTIGRAVITY_CONVERSATION_ID: 'conv',
    HERMES_SESSION_ID: 'h',
    UNRELATED_SETTING: 'kept',
  }
  const saved = Object.keys(given).map((n) => [n, process.env[n]] as const)
  Object.assign(process.env, given)
  orcaWorld([], 'launch-env')
  const w = await worker(hostAt())
  try {
    await send(w, NEW, { surface: 'chat' })
    const seen = JSON.parse(readFileSync(ORCA_ENV, 'utf8'))
    // The stand-in writes every ORCA_*, ANTIGRAVITY_*, HERMES_SESSION_* and UNRELATED_* variable it
    // received: of the first three only the profile path arrives, and the unrelated one does too.
    assert.deepEqual(seen, { ORCA_USER_DATA_PATH: '/profile/orca', UNRELATED_SETTING: 'kept' })
  } finally {
    for (const [n, v] of saved) {
      if (v === undefined) delete process.env[n]
      else process.env[n] = v
    }
    orcaWorld()
    await w.deactivate()
  }
})

test('a rejecting storage read gives a preview that defaults to chat', async () => {
  const h = mockHost({
    capabilities: GRANTED,
    results: {
      'storage.get': () => {
        throw new Error('storage is down')
      },
      'workspace.readContext': () => ({
        workspaceId: 'focus',
        branch: '',
        displayName: 'f',
        terminals: [],
      }),
      'workspace.list': () => ({ workspaces: WORKSPACES, truncated: false }),
      'agents.list': () => ({ agents: [] }),
    },
  })
  const w = await worker(h)
  const out: any = await w.request('kanban.sendPreview', { id: 'web-96', board: FILE })
  assert.equal(out.surface, 'chat')
  assert.ok(out.prompt.startsWith('Board card web-96'))
  await w.deactivate()
})

test('a spawn error is a plain failure: the CLI never ran, so nothing was sent', async () => {
  const gone = {
    ...main,
    default: (orca: Parameters<typeof main.default>[0]) =>
      main.default(orca, CLI, STORE, join(STUBS, 'no-such-orca'), undefined, PYTHON),
  }
  const w = await worker(hostAt(), gone)
  await assert.rejects(
    () => send(w, NEW, { surface: 'chat' }),
    (e: unknown) =>
      /orca agent launch failed/.test(String(e)) && !/may have been sent/.test(String(e)),
  )
  await w.deactivate()
})

test("without Orca's command line the preview says no chat can start, and a chat send is refused", async () => {
  const h = hostAt()
  const w = await worker(h, noOrca)
  const out: any = await w.request('kanban.sendPreview', { id: 'web-96', board: FILE })
  assert.equal(out.canChat, false)
  assert.equal(out.surface, 'chat')
  // Nothing is saved by the preview: the stored pick stays as it was.
  assert.equal(h.data().storage[main.SURFACE_KEY], undefined)
  await assert.rejects(
    () => send(w, NEW, { surface: 'chat' }),
    /^Error: Orca's command-line tool was not found, so a chat cannot start here\. Nothing was sent: pick Terminal under Open in\.$/,
  )
  assert.deepEqual(h.callsOf('agent.launch'), [])
  // A terminal start does not need it.
  const ok: any = await send(w, NEW, { surface: 'terminal' })
  assert.equal(ok.terminalId, 't-new')
  await w.deactivate()
  orcaWorld()
  const w2 = await worker(hostAt())
  assert.equal(
    ((await w2.request('kanban.sendPreview', { id: 'web-96', board: FILE })) as any).canChat,
    true,
  )
  await w2.deactivate()
})

// After a send the worker records the session on the card with `kanban session`, and moves the card
// to progress in the same write when the prompt is known to be going.
const changes = (w: Awaited<ReturnType<typeof worker>>) =>
  w.posts.filter((p) => p.event === 'kanban.changed').length

test('each kind of send records the session it reached and moves the card, in one write', async () => {
  const before = main.SEND_COOLDOWN.ms
  main.SEND_COOLDOWN.ms = 0
  orcaWorld(CHATS)
  cliWorld()
  const w = await worker(host())
  try {
    const posted = changes(w)
    const out: any = await send(w, { kind: 'chat', sessionId: sid(1) })
    assert.equal(out.cardError, undefined)
    await send(w, { kind: 'new', workspaceId: 'focus', agent: 'claude' }, { surface: 'terminal' })
    // A new chat is the next test's: it records the session id Orca's launch answers.
    assert.deepEqual(links(), [
      [
        'session',
        'web-96',
        '--',
        '--chat',
        sid(1),
        '--workspace',
        'focus',
        '--agent',
        'claude',
        '--progress',
        'review',
      ],
      [
        'session',
        'web-96',
        '--',
        '--terminal',
        't-new',
        '--workspace',
        'focus',
        '--agent',
        'claude',
        '--progress',
        'review',
      ],
    ])
    // Each write is followed by kanban.changed, so the pages show the moved card.
    assert.equal(changes(w) - posted, 2)
  } finally {
    main.SEND_COOLDOWN.ms = before
    orcaWorld()
    await w.deactivate()
  }
})

test('a prompt Orca could not confirm, or did not deliver, records the session and moves nothing', async () => {
  const before = main.SEND_COOLDOWN.ms
  main.SEND_COOLDOWN.ms = 0
  const w = await worker(hostAt())
  try {
    const run = async (mode: string) => {
      orcaWorld([], mode)
      cliWorld()
      await send(w, NEW, { surface: 'chat' })
      return links()
    }
    const link = (id: string, progress: boolean) => [
      'session',
      'web-96',
      '--',
      ...id.split(' '),
      '--workspace',
      FID,
      '--agent',
      'claude',
      ...(progress ? ['--progress', 'review'] : []),
    ]
    assert.deepEqual(await run(''), [link('--chat s-1', true)])
    assert.deepEqual(await run('launch-unconfirmed'), [link('--chat s-1', false)])
    assert.deepEqual(await run('launch-noprompt'), [link('--chat s-1', false)])
    // A chat Orca opened as a terminal is recorded by its terminal handle.
    assert.deepEqual(await run('launch-terminal'), [link('--terminal term_1', false)])
    // An answer that names no session still moves the card when the prompt is going, and records
    // nothing; unconfirmed, it writes nothing at all.
    assert.deepEqual(await run('launch-noid'), [
      ['session', 'web-96', '--', '--progress', 'review'],
    ])
    assert.deepEqual(await run('launch-noid-unconfirmed'), [])
  } finally {
    main.SEND_COOLDOWN.ms = before
    orcaWorld()
    await w.deactivate()
  }
})

test('a send that failed records nothing on the card', async () => {
  const before = main.SEND_COOLDOWN.ms
  main.SEND_COOLDOWN.ms = 0
  cliWorld()
  try {
    orcaWorld(CHATS, 'fail-send')
    const w = await worker(host())
    await assert.rejects(() => send(w, { kind: 'chat', sessionId: sid(1) }), /that chat is closed/)
    await w.deactivate()
    orcaWorld([], 'launch-unknown-op')
    const w3 = await worker(hostAt())
    await assert.rejects(() => send(w3, NEW, { surface: 'chat' }), /may have been sent/)
    await w3.deactivate()
    assert.deepEqual(links(), [])
  } finally {
    main.SEND_COOLDOWN.ms = before
    orcaWorld()
  }
})

test('a send whose card write fails still answers sent, and says the card was not updated', async () => {
  orcaWorld()
  cliWorld(true)
  const h = host()
  const w = await worker(h)
  try {
    const posted = changes(w)
    const out: any = await send(
      w,
      { kind: 'new', workspaceId: 'focus', agent: 'claude' },
      { surface: 'terminal' },
    )
    assert.equal(out.terminalId, 't-new')
    assert.equal(out.target.key, 'new:claude:focus')
    assert.match(
      out.cardError,
      /^Sent, but the card could not be updated: kanban: another write held the board/,
    )
    assert.equal(h.callsOf('agent.launch').length, 1)
    assert.equal(changes(w), posted)
  } finally {
    cliWorld()
    await w.deactivate()
  }
})

test('the CLI never gets the Orca session variables of the process the worker runs in', async () => {
  const given: Record<string, string> = {
    ORCA_TERMINAL_HANDLE: 'term_worker',
    ORCA_PANE_KEY: 'tab:leaf',
    ORCA_WORKSPACE_ID: 'repo::/w',
    ORCA_AGENT_SESSION_ID: 'chat-worker',
    CLAUDE_CODE_SESSION_ID: 'claude-worker',
  }
  const saved = Object.keys(given).map((n) => [n, process.env[n]] as const)
  Object.assign(process.env, given)
  orcaWorld()
  cliWorld()
  const w = await worker(host())
  try {
    await send(w, { kind: 'new', workspaceId: 'focus', agent: 'claude' }, { surface: 'terminal' })
    assert.equal(cliSessions().length, 1)
    assert.deepEqual(cliSessions()[0].env, {})
  } finally {
    for (const [n, v] of saved) {
      if (v === undefined) delete process.env[n]
      else process.env[n] = v
    }
    await w.deactivate()
  }
  assert.deepEqual(withoutSession({ ...given, PATH: '/bin' }), { PATH: '/bin' })
  assert.deepEqual(sessionArgs('web-96', { pane: 'p', workspace: 'w' }, 'review'), [
    'session',
    'web-96',
    '--',
    '--progress',
    'review',
  ])
  assert.deepEqual(sessionArgs('web-96', { chat: 'c', pane: 'p' }, 'blocked'), [
    'session',
    'web-96',
    '--',
    '--chat',
    'c',
    '--pane',
    'p',
    '--progress',
    'blocked',
  ])
  assert.equal(sessionArgs('web-96', { pane: 'p', workspace: 'w' }, null), null)
})

// The tab Orca names after the start of the prompt takes the card's id and title instead.
const TAB = `web-96 ${CARD.title}`

test('the tab name and the rename arguments: a chat by its session, a terminal by its handle', () => {
  assert.equal(tabName('web-96', 'Fix\nthe\tlogin  page '), 'web-96 Fix the login page')
  assert.equal(tabName('web-96', ''), 'web-96')
  assert.equal(tabName('web-96', ' \n '), 'web-96')
  assert.throws(() => tabName('-web', 'x'), /Invalid card id/)
  assert.deepEqual(tabRenameArgs({ chat: sid(1), terminal: null }, TAB), [
    'chat',
    'rename',
    '--session',
    sid(1),
    '--name',
    TAB,
    '--json',
  ])
  const handle = 'term_00000000-0000-4000-8000-000000000001'
  assert.deepEqual(tabRenameArgs({ terminal: handle }, TAB), [
    'terminal',
    'rename',
    '--terminal',
    handle,
    '--title',
    TAB,
    '--json',
  ])
  // A chat launch that started a terminal answers its handle, never a chat session.
  assert.deepEqual(
    parseLaunch(JSON.stringify({ ok: true, result: { outcome: { kind: 'terminal', handle } } }))
      .terminal,
    handle,
  )
  assert.deepEqual(tabRenameArgs({ chat: null, terminal: handle }, TAB)?.slice(0, 4), [
    'terminal',
    'rename',
    '--terminal',
    handle,
  ])
  assert.equal(tabRenameArgs({ chat: null, terminal: null }, TAB), null)
  assert.equal(tabRenameArgs({}, TAB), null)
  for (const bad of ['-x', '--session', 'a b', 'a;b', `a\nb`, 'x'.repeat(201)]) {
    assert.throws(() => tabRenameArgs({ chat: bad }, TAB), /cannot name session/)
    assert.throws(() => tabRenameArgs({ terminal: bad }, TAB), /cannot name session/)
  }
  assert.throws(() => tabRenameArgs({ chat: sid(1) }, ''), /cannot be empty/)
  assert.throws(() => tabRenameArgs({ terminal: handle }, ''), /cannot be empty/)
})

test("a new agent's tab takes the card's id and title: a chat, a terminal, and a chat Orca opened as a terminal", async () => {
  const before = main.SEND_COOLDOWN.ms
  main.SEND_COOLDOWN.ms = 0
  const w = await worker(hostAt())
  try {
    orcaWorld()
    await send(w, NEW, { surface: 'chat' })
    await renamed()
    assert.deepEqual(renames(), [['chat', 'rename', '--session', 's-1', '--name', TAB, '--json']])
    orcaWorld()
    await send(w, NEW, { surface: 'terminal' })
    await renamed()
    assert.deepEqual(renames(), [
      ['terminal', 'rename', '--terminal', 't-new', '--title', TAB, '--json'],
    ])
    orcaWorld([], 'launch-terminal')
    await send(w, NEW, { surface: 'chat' })
    await renamed()
    assert.deepEqual(renames(), [
      ['terminal', 'rename', '--terminal', 'term_1', '--title', TAB, '--json'],
    ])
    // The rename runs after the launch, and the prompt carries no card text.
    assert.deepEqual(
      orcaCalls()
        .map((a) => a.slice(0, 2).join(' '))
        .filter((c) => c !== 'agent installed'),
      ['agent list', 'agent launch', 'terminal rename'],
    )
    assert.ok(!PROMPT.includes(CARD.title))
    assert.ok(!w.logs.some((l) => /not named/.test(l)))
  } finally {
    main.SEND_COOLDOWN.ms = before
    orcaWorld()
    await w.deactivate()
  }
})

test('a send to an existing chat renames nothing', async () => {
  const before = main.SEND_COOLDOWN.ms
  main.SEND_COOLDOWN.ms = 0
  orcaWorld(CHATS)
  const w = await worker(host())
  try {
    await send(w, { kind: 'chat', sessionId: sid(1) })
    assert.equal(main.RENAMES.size, 0)
    assert.equal(orcaSends().length, 1)
    assert.deepEqual(renames(), [])
  } finally {
    main.SEND_COOLDOWN.ms = before
    orcaWorld()
    await w.deactivate()
  }
})

test('a rename that fails or times out still answers sent, records the session, moves the card and logs why', async () => {
  const before = { ...main.ORCA_TIMEOUTS }
  main.ORCA_TIMEOUTS.renameMs = 300
  const cooldown = main.SEND_COOLDOWN.ms
  main.SEND_COOLDOWN.ms = 0
  const w = await worker(hostAt())
  try {
    for (const [mode, why] of [
      ['fail-rename', /orca chat rename failed: no such session/],
      ['rename-notok', /orca chat rename refused: renaming is not available/],
      ['hang-rename', /orca chat rename failed: no answer in 0 s/],
    ] as const) {
      orcaWorld([], mode)
      cliWorld()
      const logged = w.logs.length
      const out: any = await send(w, NEW, { surface: 'chat' })
      assert.equal(out.terminalId, null)
      assert.equal(out.cardError, undefined)
      assert.deepEqual(out.started, {
        surface: 'chat',
        why: null,
        delivery: 'delivered',
        warning: null,
      })
      await renamed()
      assert.equal(renames().length, 1)
      assert.deepEqual(links(), [
        [
          'session',
          'web-96',
          '--',
          '--chat',
          's-1',
          '--workspace',
          FID,
          '--agent',
          'claude',
          '--progress',
          'review',
        ],
      ])
      const fresh = w.logs.slice(logged)
      assert.ok(fresh.some((l) => /^sent web-96 /.test(l)))
      assert.ok(
        fresh.some((l) => l.startsWith('tab of web-96 not named: ') && why.test(l)),
        `${mode}: ${fresh.join(' | ')}`,
      )
    }
  } finally {
    await renamed()
    Object.assign(main.ORCA_TIMEOUTS, before)
    main.SEND_COOLDOWN.ms = cooldown
    orcaWorld()
    await w.deactivate()
  }
  // The gate shuts for the cooldown after a send whose rename failed, as after any other.
  orcaWorld([], 'fail-rename')
  const g = await worker(hostAt())
  try {
    await send(g, NEW, { surface: 'terminal' })
    await assert.rejects(
      () => send(g, NEW, { surface: 'terminal' }),
      /A card just went to New Claude agent/,
    )
  } finally {
    await renamed()
    orcaWorld()
    await g.deactivate()
  }
})

test("a rename that hangs never holds up the send's answer", async () => {
  const before = { ...main.ORCA_TIMEOUTS }
  // The stand-in answers a rename after 3 s; the worker stops waiting after 1 s.
  main.ORCA_TIMEOUTS.renameMs = 1000
  orcaWorld([], 'hang-rename')
  cliWorld()
  const w = await worker(hostAt())
  try {
    const out: any = await send(w, NEW, { surface: 'chat' })
    // The page has its answer, the card its session, while the rename is still running.
    assert.equal(out.started.delivery, 'delivered')
    assert.equal(out.cardError, undefined)
    assert.equal(links().length, 1)
    assert.equal(main.RENAMES.size, 1)
    assert.ok(!w.logs.some((l) => /not named/.test(l)))
    await renamed()
    assert.ok(
      w.logs.includes('tab of web-96 not named: orca chat rename failed: no answer in 1 s'),
      w.logs.join(' | '),
    )
  } finally {
    Object.assign(main.ORCA_TIMEOUTS, before)
    orcaWorld()
    await w.deactivate()
  }
})

test("without Orca's command line, or when the launch named no session, the tab is left as Orca names it", async () => {
  const before = main.SEND_COOLDOWN.ms
  main.SEND_COOLDOWN.ms = 0
  cliWorld()
  try {
    orcaWorld()
    const w = await worker(hostAt(), noOrca)
    const out: any = await send(w, NEW, { surface: 'terminal' })
    await renamed()
    assert.equal(out.terminalId, 't-new')
    assert.deepEqual(orcaCalls(), [])
    assert.ok(w.logs.includes("tab of web-96 not named: Orca's command-line tool was not found"))
    await w.deactivate()
    orcaWorld([], 'launch-noid')
    const n = await worker(hostAt())
    await send(n, NEW, { surface: 'chat' })
    await renamed()
    assert.deepEqual(renames(), [])
    assert.ok(n.logs.includes("tab of web-96 not named: Orca's launch named no session"))
    await n.deactivate()
  } finally {
    main.SEND_COOLDOWN.ms = before
    orcaWorld()
  }
})

test("withExtra appends the person's text after the prompt on one line, and refuses what is not text or is too long", () => {
  assert.equal(withExtra('p', undefined), 'p')
  for (const empty of ['', '   ', '\n\t \n']) assert.equal(withExtra('p', empty), 'p')
  assert.equal(
    withExtra('p', 'Start with\n\nthe tab,\tthen   stop. \n'),
    'p Start with the tab, then stop.',
  )
  assert.equal(withExtra('p', 'a\u2028b\u0007c'), 'p a b c')
  assert.equal(withExtra('p', 'x'.repeat(EXTRA_MAX)), `p ${'x'.repeat(EXTRA_MAX)}`)
  assert.throws(
    () => withExtra('p', 'x'.repeat(EXTRA_MAX + 1)),
    /The text added to the prompt is longer than 2000 characters\. Nothing was sent\./,
  )
  // The limit is on the raw text, before it is flattened.
  assert.throws(() => withExtra('p', ' '.repeat(EXTRA_MAX + 1)), /longer than 2000/)
  // Other line breaks and control characters become spaces.
  assert.equal(withExtra('p', 'a\rb\u001bc\u2029d\u0085e'), 'p a b c d e')
  for (const bad of [5, {}, null, ['x'], true])
    assert.throws(() => withExtra('p', bad), /Nothing was sent/)
})

test('send appends the added text, flattened, on all three paths; without it the prompt is unchanged', async () => {
  const TEXT = 'Start with the tab.\n\tLeave billing alone.'
  const FLAT = `${PROMPT} Start with the tab. Leave billing alone.`
  // An existing chat.
  orcaWorld(CHATS)
  let w = await worker(host())
  await send(w, { kind: 'chat', sessionId: sid(1) }, { extra: TEXT })
  assert.deepEqual(orcaSends(), [
    ['agent', 'send', '--id', `orca_session_id:${sid(1)}`, '--text', FLAT, '--json'],
  ])
  await w.deactivate()
  // A new chat.
  orcaWorld()
  let h = hostAt()
  w = await worker(h)
  await send(w, NEW, { surface: 'chat', extra: TEXT })
  assert.equal(launches()[0][launches()[0].indexOf('--prompt') + 1], FLAT)
  await w.deactivate()
  // A new terminal.
  h = hostAt()
  w = await worker(h)
  await send(w, NEW, { surface: 'terminal', extra: TEXT })
  assert.deepEqual(h.callsOf('agent.launch'), [{ workspaceId: FID, agent: 'claude', prompt: FLAT }])
  await w.deactivate()
  // Blank or absent: the prompt as it is.
  h = hostAt()
  w = await worker(h)
  await send(w, NEW, { surface: 'terminal', extra: ' \n ' })
  assert.deepEqual(h.callsOf('agent.launch'), [
    { workspaceId: FID, agent: 'claude', prompt: PROMPT },
  ])
  await w.deactivate()
  orcaWorld()
})

test('a refused added text sends nothing and starts no cooldown', async () => {
  orcaWorld()
  const before = main.SEND_COOLDOWN.ms
  main.SEND_COOLDOWN.ms = 60_000
  try {
    const h = hostAt()
    const w = await worker(h)
    for (const extra of ['x'.repeat(EXTRA_MAX + 1), 7, { text: 'hi' }]) {
      await assert.rejects(() => send(w, NEW, { surface: 'terminal', extra }), /Nothing was sent/)
    }
    assert.deepEqual(h.callsOf('agent.launch'), [])
    assert.deepEqual(launches(), [])
    // The target is not held: a correct send right after goes through.
    await send(w, NEW, { surface: 'terminal', extra: 'fine' })
    assert.deepEqual(h.callsOf('agent.launch'), [
      { workspaceId: FID, agent: 'claude', prompt: `${PROMPT} fine` },
    ])
    await w.deactivate()
  } finally {
    main.SEND_COOLDOWN.ms = before
    orcaWorld()
  }
})

test('a refused added text answers its own error even for a target Orca does not list, and a chat target is not sent to', async () => {
  orcaWorld(CHATS)
  const before = main.SEND_COOLDOWN.ms
  main.SEND_COOLDOWN.ms = 60_000
  try {
    const w = await worker(host())
    const long = 'x'.repeat(EXTRA_MAX + 1)
    // The refusal comes before the target lookup.
    await assert.rejects(
      () => send(w, { kind: 'chat', sessionId: 'nobody' }, { extra: long }),
      /longer than 2000 characters/,
    )
    await assert.rejects(
      () => send(w, { kind: 'shell', command: 'x' }, { extra: 3 }),
      /The text added to the prompt is not text/,
    )
    // An existing chat: nothing sent, no cooldown.
    await assert.rejects(
      () => send(w, { kind: 'chat', sessionId: sid(1) }, { extra: long }),
      /longer than 2000 characters/,
    )
    assert.deepEqual(orcaSends(), [])
    await send(w, { kind: 'chat', sessionId: sid(1) }, { extra: 'fine' })
    assert.deepEqual(orcaSends(), [
      ['agent', 'send', '--id', `orca_session_id:${sid(1)}`, '--text', `${PROMPT} fine`, '--json'],
    ])
    await w.deactivate()
  } finally {
    main.SEND_COOLDOWN.ms = before
    orcaWorld()
  }
})
