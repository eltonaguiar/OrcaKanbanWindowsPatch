// How agents find the boards (src/agents.ts, run by the worker when it starts): the launcher in the
// store, the skill in ~/.claude/skills and ~/.agents/skills, and the panel's Turn on, Not now and
// switch. HOME and KANBAN_HOME point at temporary folders for the whole file, and each test makes its
// own, so nothing here reaches the user's ~/.claude, ~/.agents or ~/.local/share/agent-kanban.
import './testenv'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { shownPath } from './send'
import { writePython } from './testenv'
import * as main from './worker'
import {
  agentLauncher,
  installSkill,
  launcherCmdPath,
  launcherCmdText,
  launcherPath,
  launcherText,
  SKILL_DESCRIPTION,
  SKILL_VERSION,
  skillState,
  skillText,
  writeLauncher,
} from './agents'

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)))
/** The skill the worker writes for a launcher in `store`: the launcher agents are sent to there, as
 * the worker shows it. Answered for the pair a start writes, not for what is on disk yet: the worker
 * writes the launcher before the skill, so on Windows the skill names the `.cmd`. */
const skillOf = (store: string): string =>
  skillText(shownPath(process.platform === 'win32' ? launcherCmdPath(store) : launcherPath(store)))
/** A path in `home` as the panel shows it: the home folder in full where no shell expands `~` (CMD),
 * `~/...` under it where one does. */
const shownAt = (home: string, ...parts: string[]): string => shownPath(join(home, ...parts), home)

/** A fresh HOME (with ~/.claude unless `claude` is false) and KANBAN_HOME, set in the environment
 * for the test, with a stand-in CLI. The store sits outside HOME, so paths show in full. */
function sandbox(prefix: string, claude: boolean = true) {
  const top = temp(prefix)
  const home = join(top, 'home')
  const store = join(top, 'store')
  mkdirSync(home)
  if (claude) mkdirSync(join(home, '.claude'))
  process.env.HOME = home
  // Windows: os.homedir() reads USERPROFILE, so HOME alone would leave the person's own profile in use.
  if (process.platform === 'win32') process.env.USERPROFILE = home
  process.env.KANBAN_HOME = store
  assert.equal(homedir(), home)
  return {
    top,
    home,
    store,
    skills: join(home, '.claude', 'skills'),
    shared: join(home, '.agents', 'skills'),
    cli: stubCli(join(top, 'plugin', 'cli')),
  }
}
sandbox('kanban-agents-file-')

/** A stand-in `python3` that refuses to run without `-I`; the launcher finds it first on PATH. */
const PYTHON = writePython(temp('kanban-agents-python-'))

/** A stand-in CLI that prints its arguments, one per line, and the store it would read. */
function stubCli(dir: string, name: string = 'kanban'): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(
    file,
    '#!/bin/sh\nfor a in "$@"; do echo "arg:$a"; done\necho "home:$KANBAN_HOME"\n',
  )
  chmodSync(file, 0o755)
  return file
}

type AgentsState = {
  on: boolean
  problem: string | null
  gap?: string
  stranded?: string[]
  edited?: string[]
  asked: boolean
}
/** The agents of each skills folder, as the panel names them when one is left out. */
const CLAUDE = 'Claude Code'
const OTHERS = 'Codex, Gemini CLI and other agents'
/** Storage holding the person's choice to have the skill written. */
const chose = (choice: string) => ({ [main.AGENTS_KEY]: choice })
/** The worker over `cli`, `store` and the skills folders of the home folder `skills` sits in (it is
 * `<home>/.claude/skills`), with the plugin's storage holding `storage`. */
async function mount(
  cli: string,
  store: string,
  skills: string | null,
  storage: Record<string, any> = {},
) {
  const host = mockHost({ storage })
  const worker = await mountWorker(
    {
      ...main,
      default: (o: Parameters<typeof main.default>[0]) =>
        main.default(o, cli, store, null, skills && dirname(dirname(skills)), PYTHON),
    },
    { host },
  )
  // kanban.agents answers once the start-up writes are done.
  const state = (await worker.request('kanban.agents')) as AgentsState
  return { host, worker, state }
}

/** Runs the launcher with `path` as PATH (default: the stand-in `python3`'s folder, then the
 * inherited PATH). */
const runLauncher = (file: string, args: string[], home?: string, path?: string) => {
  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: path ?? `${dirname(PYTHON)}:${process.env.PATH ?? ''}`,
  }
  if (home) env.KANBAN_HOME = home
  else delete env.KANBAN_HOME
  return spawnSync(file, args, { env, encoding: 'utf8' })
}

/** A skill file at `version` whose marker hashes `body`, as the plugin writes one. */
const marked = (body: string, version: number) =>
  `${body}<!-- agent-kanban-skill ${version} ${createHash('sha256').update(body).digest('hex').slice(0, 16)} -->\n`
const bodyOf = (text: string) => text.slice(0, text.lastIndexOf('<!-- agent-kanban-skill'))

test("the launcher runs the loaded plugin's CLI with every argument, follows the plugin when it moves, and names the missing CLI when it is gone", async () => {
  // The launcher is a `#!/bin/sh` script, which Windows cannot run; the `.cmd` counterpart is run by
  // CMD for real above. Mode bits are POSIX too: NTFS reports 0o666 whatever the ACL says.
  if (process.platform === 'win32') return
  const { top, store, cli: first } = sandbox('kanban-launch-')
  const { worker } = await mount(first, store, null)
  const file = launcherPath(store)
  const st = lstatSync(file)
  assert.ok(st.isFile() && !st.isSymbolicLink())
  assert.equal(st.mode & 0o777, 0o755)
  assert.equal(lstatSync(join(store, 'bin')).mode & 0o022, 0)
  assert.equal(readFileSync(file, 'utf8'), launcherText(first, store))
  let out = runLauncher(file, ['note', 'web-1', 'two words', '--', '-h'])
  assert.equal(out.status, 0, out.stderr)
  assert.equal(out.stdout, `arg:note\narg:web-1\narg:two words\narg:--\narg:-h\nhome:${store}\n`)
  // KANBAN_HOME in the caller's environment wins over the store the launcher was written for.
  assert.match(runLauncher(file, ['where'], '/elsewhere').stdout, /home:\/elsewhere\n$/)
  await worker.deactivate()

  // The plugin loads from another folder: the next start points the launcher at that copy.
  const moved = stubCli(join(top, "plugin b's copy", 'cli'))
  const again = await mount(moved, store, null)
  assert.equal(readFileSync(file, 'utf8'), launcherText(moved, store))
  assert.equal(runLauncher(file, ['list']).stdout, `arg:list\nhome:${store}\n`)
  await again.worker.deactivate()

  rmSync(join(top, "plugin b's copy"), { recursive: true })
  out = runLauncher(file, ['list'])
  assert.equal(out.status, 1)
  assert.equal(out.stdout, '')
  assert.equal(out.stderr, `Agent Kanban's CLI is missing at ${moved}; open Orca to restore it\n`)
  // The CLI's default store names no store in the launcher: KANBAN_HOME stays the caller's.
  assert.ok(!/KANBAN_HOME/.test(launcherText('/x/cli/kanban')))
})

test('the launcher finds python3 on PATH alone and runs the CLI in isolated mode with every argument', () => {
  if (process.platform === 'win32') return // a `#!/bin/sh` script; the `.cmd` launcher is run above
  const { store, cli } = sandbox('kanban-launch-path-')
  const file = join(store, 'bin', 'kanban')
  mkdirSync(join(store, 'bin'), { recursive: true })
  writeFileSync(file, launcherText(cli, store), { mode: 0o755 })
  // No /usr/bin or /bin on PATH: only the stand-in interpreter's folder.
  const out = runLauncher(file, ['note', 'two words', '-h'], undefined, dirname(PYTHON))
  assert.equal(out.status, 0, out.stderr)
  assert.equal(out.stdout, `arg:note\narg:two words\narg:-h\nhome:${store}\n`)
})

test('the launcher says Agent Kanban needs python3 on PATH, and exits 1, when PATH has none', () => {
  if (process.platform === 'win32') return // a `#!/bin/sh` script; the `.cmd` launcher is run above
  const { top, store, cli } = sandbox('kanban-launch-nopy-')
  const file = join(store, 'bin', 'kanban')
  mkdirSync(join(store, 'bin'), { recursive: true })
  writeFileSync(file, launcherText(cli, store), { mode: 0o755 })
  const empty = join(top, 'empty')
  mkdirSync(empty)
  const out = runLauncher(file, ['list'], undefined, empty)
  assert.equal(out.status, 1)
  assert.equal(out.stdout, '')
  assert.equal(out.stderr, 'Agent Kanban needs python3 on PATH\n')
})

test('the cmd launcher names the same CLI the shell launcher does, one CRLF line each, and no store when the store is the default', () => {
  const text = launcherCmdText('C:\\p\\cli\\kanban', 'C:\\s')
  assert.match(text, /^@echo off\r\n/)
  // CRLF on every line: a bare LF leaves the last character of a path in some CMD builds.
  assert.ok(!/(^|[^\r])\n/.test(text), 'every line ends CRLF')
  assert.ok(text.includes('set "CLI=C:\\p\\cli\\kanban"\r\n'))
  assert.ok(text.includes('set "STORE=C:\\s"\r\n'))
  // The exit status is the CLI's own: `%*` passes every argument through, and `exit /b %ERRORLEVEL%`
  // on a line of its own reads it after python ran (inside a `( … )` block it would not).
  assert.ok(text.includes('python -I "%CLI%" %*\r\nexit /b %ERRORLEVEL%\r\n'))
  assert.ok(!/[(] .*& exit \/b/.test(text))
  assert.ok(!/EnableDelayedExpansion/.test(text))
  // One `setlocal`, so `CLI`, `STORE` and `KANBAN_HOME` do not outlive the run in the caller's
  // environment; without it, a launcher invoked from a shell that was already open would leave a
  // stale CLI behind after the plugin moved.
  assert.equal(text.split('setlocal').length - 1, 1)
  assert.ok(text.includes('exit /b 1\r\n'))
  const plain = launcherCmdText('/x/cli/kanban')
  assert.ok(!/set "STORE=/.test(plain))
  assert.ok(!/set "KANBAN_HOME=/.test(plain))
  assert.ok(plain.includes('if not exist "%CLI%" goto nobin'))
})

test('with the default store the cmd launcher assigns neither STORE nor KANBAN_HOME, so the caller keeps its own', () => {
  const text = launcherCmdText('C:\\p\\cli\\kanban')
  assert.ok(!/set "STORE=/.test(text))
  assert.ok(!/set "KANBAN_HOME=/.test(text))
  // The CLI then reads its own default store, as it does under the shell launcher.
  assert.ok(text.includes('set "CLI=C:\\p\\cli\\kanban"\r\n'))
})

test('on Windows the launcher is a .cmd beside the script, CMD runs it with the arguments and the store, and a missing CLI is exit 1', () => {
  const { top, store, cli } = sandbox('kanban-launch-cmd-')
  writeLauncher(store, cli, false)
  const script = launcherPath(store)
  const cmd = launcherCmdPath(store)
  assert.ok(existsSync(script))
  // Not Windows: no .cmd is written, and the POSIX script stays the launcher agents run.
  if (process.platform !== 'win32') {
    assert.ok(!existsSync(cmd))
    assert.equal(agentLauncher(store, 'linux'), script)
    assert.equal(agentLauncher(store, 'win32'), script)
    return
  }
  assert.equal(readFileSync(cmd, 'utf8'), launcherCmdText(cli, store))
  assert.equal(agentLauncher(store), cmd)
  assert.equal(agentLauncher(store, 'linux'), script)
  const run = (...args: string[]) =>
    spawnSync('cmd.exe', ['/c', cmd, ...args], { encoding: 'utf8', env: { ...process.env } })
  // The stand-in CLI is a shell script, so a real run needs a Python one.
  const py = join(top, 'cli-py', 'kanban.py')
  mkdirSync(dirname(py), { recursive: true })
  writeFileSync(
    py,
    'import os, sys\nprint("arg:" + sys.argv[1])\nprint("home:" + os.environ.get("KANBAN_HOME", ""))\n',
  )
  writeFileSync(cmd, launcherCmdText(py, store))
  const out = run('list')
  assert.equal(out.status, 0, out.stdout + out.stderr)
  assert.equal(out.stdout, `arg:list\r\nhome:${store}\r\n`)
  // KANBAN_HOME in the caller's environment wins, as in the shell launcher.
  const kept = spawnSync('cmd.exe', ['/c', cmd, 'where'], {
    encoding: 'utf8',
    env: { ...process.env, KANBAN_HOME: join(top, 'elsewhere') },
  })
  assert.match(kept.stdout, /home:.*elsewhere\r\n$/)
  // A CLI that is gone says so and exits 1, rather than reporting success as the script does.
  writeFileSync(cmd, launcherCmdText(join(top, 'gone', 'kanban'), store))
  const missing = run('list')
  assert.equal(missing.status, 1)
  assert.match(`${missing.stdout}${missing.stderr}`, /CLI is missing at /)
})

test("the launcher is written only in a bin folder of the user's that nobody else can write to", async () => {
  const { store, cli } = sandbox('kanban-launch-perm-')
  const bin = join(store, 'bin')
  mkdirSync(bin, { recursive: true })
  // Windows: Node reports 0o666 whatever the folder's ACL, so its mode proves nothing there and
  // writeLauncher does not refuse on it (see its `process.platform !== 'win32'` guard).
  if (process.platform !== 'win32')
    for (const mode of [0o775, 0o757, 0o777]) {
      chmodSync(bin, mode)
      assert.throws(
        () => writeLauncher(store, cli, false),
        new RegExp(`can be written by others \\(mode ${mode.toString(8)}\\): run chmod 755`),
      )
      assert.ok(!existsSync(launcherPath(store)))
    }
  // The worker logs the refusal and starts anyway; nothing is written.
  const { worker } = await mount(cli, store, null)
  assert.equal(existsSync(launcherPath(store)), process.platform === 'win32')
  await worker.deactivate()
  chmodSync(bin, 0o755)
  writeLauncher(store, cli, false)
  assert.ok(existsSync(launcherPath(store)))

  const plain = join(store, 'other')
  mkdirSync(plain)
  writeFileSync(join(plain, 'bin'), 'a file\n')
  assert.throws(() => writeLauncher(plain, cli, false), /is not a folder/)
  // A bin folder of another user (root's /usr/bin) is refused before anything is written.
  if (process.platform !== 'win32' && process.getuid?.() !== 0)
    assert.throws(() => writeLauncher('/usr', cli, false), /\/usr\/bin belongs to another user/)
})

test('the skill is written with its single-sentence description of explicit tracking, sends agents to prime, and leaves other skills alone', async () => {
  const { store, skills, shared, cli } = sandbox('kanban-skill-')
  mkdirSync(join(skills, 'other'), { recursive: true })
  writeFileSync(join(skills, 'other', 'SKILL.md'), 'not ours\n')
  const { worker, state } = await mount(cli, store, skills, chose('on'))
  assert.deepEqual(state, { on: true, problem: null, asked: true })
  const text = readFileSync(join(skills, 'agent-kanban', 'SKILL.md'), 'utf8')
  assert.equal(text, skillOf(store))
  // The same file for the agents that read ~/.agents/skills, which is made for it.
  assert.equal(readFileSync(join(shared, 'agent-kanban', 'SKILL.md'), 'utf8'), text)
  assert.deepEqual(readdirSync(shared), ['agent-kanban'])
  assert.match(text, /^---\nname: agent-kanban\ndescription: (.+)\n---\n/)
  assert.equal(JSON.parse(/^description: (.+)$/m.exec(text)![1]), SKILL_DESCRIPTION)
  // One sentence that names what triggers it, and none of the words that collide with planning,
  // Claude's own memory or listing files.
  assert.equal(SKILL_DESCRIPTION.split(/\.(\s|$)/).filter((s) => s.trim()).length, 1)
  for (const word of [
    'explicitly asks to track',
    'track this',
    'which is their to-do and task list',
    'add items to their board, to-do list or task list',
    'add these to my to-do list',
    'make cards for',
    'board, cards or Agent Kanban',
    'web-12',
    'starts with "Board card <id>:"',
  ])
    assert.ok(SKILL_DESCRIPTION.includes(word), word)
  assert.ok(!/\b(remember|plan|planning|list things)\b/i.test(SKILL_DESCRIPTION))
  assert.ok(text.includes(`Run \`${shownPath(agentLauncher(store))} prime\``))
  assert.match(text, /says Agent Kanban's CLI is missing/)
  assert.match(text, new RegExp(`\\n<!-- agent-kanban-skill ${SKILL_VERSION} [0-9a-f]{16} -->\\n$`))
  assert.equal(text, marked(bodyOf(text), SKILL_VERSION))
  assert.equal(readFileSync(join(skills, 'other', 'SKILL.md'), 'utf8'), 'not ours\n')
  assert.deepEqual(readdirSync(join(skills, 'agent-kanban')), ['SKILL.md'])
  await worker.deactivate()
})

test("the worker's own defaults are HOME's ~/.claude/skills and ~/.agents/skills, and KANBAN_HOME", async () => {
  const { home, store, cli } = sandbox('kanban-skill-d-')
  const host = mockHost({ storage: chose('on') })
  const worker = await mountWorker(
    { ...main, default: (o: Parameters<typeof main.default>[0]) => main.default(o, cli) },
    { host },
  )
  assert.deepEqual(await worker.request('kanban.agents'), { on: true, problem: null, asked: true })
  assert.ok(existsSync(launcherPath(store)))
  for (const dir of ['.claude', '.agents'])
    assert.equal(
      readFileSync(join(home, dir, 'skills', 'agent-kanban', 'SKILL.md'), 'utf8'),
      skillOf(store),
    )
  await worker.deactivate()
})

test("a copy saved by an editor that only changed whitespace is not edited, and a start puts back the plugin's text", async () => {
  const { store, skills, cli } = sandbox('kanban-skill-ws-')
  const file = join(skills, 'agent-kanban', 'SKILL.md')
  mkdirSync(join(skills, 'agent-kanban'), { recursive: true })
  const current = skillOf(store)
  const [body, marker] = [bodyOf(current), current.slice(bodyOf(current).length)]
  // A Markdown editor's hard breaks (two spaces at line ends), Windows line ends, a blank line
  // before the marker, and no newline after it.
  for (const saved of [
    current.replace(/missing:\n/, 'missing:  \n').replace(/here,\n/, 'here,  \n'),
    current.replace(/\n/g, '\r\n'),
    `${body}\n${marker}`,
    `${body}${marker.trimEnd()}`,
  ]) {
    writeFileSync(file, saved)
    const now = skillState(skills)
    assert.equal(now.kind === 'ours' && now.edited, false, JSON.stringify(saved))
    await (await mount(cli, store, skills, chose('on'))).worker.deactivate()
    assert.equal(readFileSync(file, 'utf8'), current)
  }
  // A changed word is an edit.
  writeFileSync(file, current.replace('follow the guide', 'read the guide'))
  const now = skillState(skills)
  assert.equal(now.kind === 'ours' && now.edited, true)
})

test('an unedited skill is replaced when older or naming another launcher; a newer or edited copy is kept', async () => {
  const { top, home, store, skills, cli } = sandbox('kanban-skill-v-')
  const file = join(skills, 'agent-kanban', 'SKILL.md')
  mkdirSync(join(skills, 'agent-kanban'), { recursive: true })
  const current = skillOf(store)
  writeFileSync(file, marked(bodyOf(current).replace('Run ', 'Please run '), SKILL_VERSION - 1))
  await (await mount(cli, store, skills, chose('on'))).worker.deactivate()
  assert.equal(readFileSync(file, 'utf8'), current)

  // Same version, another store: the launcher it names moved, so it is written again.
  const other = join(top, 'other-store')
  await (await mount(cli, other, skills, chose('on'))).worker.deactivate()
  assert.equal(readFileSync(file, 'utf8'), skillOf(other))

  // A newer copy (another Agent Kanban, updated first) is not downgraded.
  const newer = marked(`${bodyOf(current)}newer body\n`, SKILL_VERSION + 1)
  writeFileSync(file, newer)
  const kept = await mount(cli, store, skills, chose('on'))
  assert.equal(readFileSync(file, 'utf8'), newer)
  assert.deepEqual(kept.state, { on: true, problem: null, asked: true })
  await kept.worker.deactivate()

  // An older copy someone edited, and one whose marker has no hash, are theirs now.
  for (const edited of [
    `${bodyOf(marked(bodyOf(current), SKILL_VERSION - 1))}Also note the user's own rule.\n<!-- agent-kanban-skill ${SKILL_VERSION - 1} ${'0'.repeat(16)} -->\n`,
    current.replace(/ [0-9a-f]{16} -->/, ' -->'),
  ]) {
    writeFileSync(file, edited)
    const e = await mount(cli, other, skills, chose('on'))
    assert.equal(readFileSync(file, 'utf8'), edited)
    assert.deepEqual(e.state, {
      on: true,
      problem: null,
      edited: [shownAt(home, '.claude', 'skills')],
      asked: true,
    })
    await e.worker.deactivate()
    assert.equal(installSkill(skills, skillOf(other)), 'edited')
  }
})

test('the skill is written under ~/.claude only once it exists, under ~/.agents always, and only inside the home folder', async () => {
  // No ~/.claude: only ~/.agents/skills gets the skill, and ~/.claude is not created.
  const none = sandbox('kanban-skill-h-', false)
  const a = await mount(none.cli, none.store, none.skills)
  assert.ok(!existsSync(join(none.home, '.claude')))
  assert.deepEqual(a.state, { on: false, problem: null, asked: false })
  assert.deepEqual(await a.worker.request('kanban.setAgents', { on: true }), {
    on: true,
    problem: null,
    asked: true,
  })
  assert.ok(!existsSync(join(none.home, '.claude')))
  assert.ok(existsSync(join(none.shared, 'agent-kanban', 'SKILL.md')))
  await a.worker.request('kanban.setAgents', { on: false })
  assert.ok(!existsSync(join(none.shared, 'agent-kanban')))
  await a.worker.deactivate()

  // ~/.claude, ~/.claude/skills, ~/.agents or ~/.agents/skills links outside the home folder:
  // nothing is written there, the other folder still gets the skill, and the panel names the
  // agents left out.
  for (const link of ['.claude', join('.claude', 'skills'), '.agents', join('.agents', 'skills')]) {
    const s = sandbox('kanban-skill-o-', link !== '.claude')
    const outside = join(s.top, 'outside')
    mkdirSync(outside)
    mkdirSync(dirname(join(s.home, link)), { recursive: true })
    symlinkSync(outside, join(s.home, link))
    const top = link.split(/[\\/]/)[0]
    const [other, who] = top === '.claude' ? [s.shared, CLAUDE] : [s.skills, OTHERS]
    const gap = `Not written for ${who}: ${shownAt(s.home, top, 'skills')} is outside your home folder`
    const b = await mount(s.cli, s.store, s.skills)
    assert.deepEqual(b.state, { on: false, problem: null, gap, asked: false })
    assert.deepEqual(await b.worker.request('kanban.setAgents', { on: true }), {
      on: true,
      problem: null,
      gap,
      asked: true,
    })
    assert.deepEqual(readdirSync(outside), [])
    assert.ok(existsSync(join(other, 'agent-kanban', 'SKILL.md')), link)
    await b.worker.deactivate()
    // A start with the choice stored on writes the other folder alone too.
    rmSync(join(other, 'agent-kanban'), { recursive: true })
    const started = await mount(s.cli, s.store, s.skills, chose('on'))
    assert.deepEqual(readdirSync(outside), [])
    assert.ok(existsSync(join(other, 'agent-kanban', 'SKILL.md')), link)
    await started.worker.deactivate()
  }

  // A link to a folder that does not exist is never followed to make it.
  const dangling = sandbox('kanban-skill-g-')
  symlinkSync(join(dangling.top, 'nowhere'), join(dangling.home, '.agents'))
  const g = await mount(dangling.cli, dangling.store, dangling.skills, chose('on'))
  assert.equal(
    g.state.gap,
    `Not written for ${OTHERS}: ${shownAt(dangling.home, '.agents', 'skills')} is outside your home folder`,
  )
  assert.ok(!existsSync(join(dangling.top, 'nowhere')))
  assert.ok(existsSync(join(dangling.skills, 'agent-kanban', 'SKILL.md')))
  await g.worker.deactivate()

  // A file where ~/.agents should be, or a ~/.agents that cannot be written: nothing is written
  // there, and Claude Code's folder still gets the skill.
  const filed = sandbox('kanban-skill-f-')
  writeFileSync(join(filed.home, '.agents'), 'a file\n')
  const f = await mount(filed.cli, filed.store, filed.skills, chose('on'))
  assert.equal(
    f.state.gap,
    `Not written for ${OTHERS}: ${shownAt(filed.home, '.agents', 'skills')} or the folder above it is not a folder`,
  )
  assert.ok(existsSync(join(filed.skills, 'agent-kanban', 'SKILL.md')))
  await f.worker.deactivate()
  // A folder that cannot be written fails at the write, and the other is still written: Turn on
  // stores the choice once a copy is in place, tells the panels, then reports the failure. Turn off
  // still tries a folder that holds a copy and cannot be written, and reports that failure too.
  // A read-only folder refuses a write with EACCES on POSIX. NTFS has no such bit (chmod only
  // touches the read-only attribute), so the ACL decides and the write succeeds.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const locked = sandbox('kanban-skill-r-')
    mkdirSync(join(locked.home, '.agents'), { mode: 0o555 })
    const r = await mount(locked.cli, locked.store, locked.skills)
    await assert.rejects(() => r.worker.request('kanban.setAgents', { on: true }), /EACCES/)
    assert.equal(r.host.data().storage[main.AGENTS_KEY], 'on')
    assert.ok(existsSync(join(locked.skills, 'agent-kanban', 'SKILL.md')))
    const unwritten = `Not written for ${OTHERS}: ${shownAt(locked.home, '.agents', 'skills')} could not be written (EACCES)`
    assert.deepEqual(
      r.worker.posts.filter((p) => p.event === 'kanban.agents.changed').map((p) => p.payload),
      [{ on: true, problem: null, asked: true, gap: unwritten }],
    )
    // A start with the choice on tries the folder again, and the panel keeps naming the agents left out.
    const again = await mount(locked.cli, locked.store, locked.skills, chose('on'))
    assert.equal(again.state.gap, unwritten)
    await again.worker.deactivate()
    chmodSync(join(locked.home, '.agents'), 0o755)
    assert.ok(!existsSync(locked.shared))
    assert.equal((await r.worker.request('kanban.setAgents', { on: true })).gap, undefined)
    chmodSync(join(locked.shared, 'agent-kanban'), 0o555)
    await assert.rejects(() => r.worker.request('kanban.setAgents', { on: false }), /EACCES/)
    assert.equal(r.host.data().storage[main.AGENTS_KEY], 'off')
    assert.ok(!existsSync(join(locked.skills, 'agent-kanban')))
    assert.ok(existsSync(join(locked.shared, 'agent-kanban', 'SKILL.md')))
    assert.deepEqual((await r.worker.request('kanban.agents')).on, true)
    chmodSync(join(locked.shared, 'agent-kanban'), 0o755)
    await r.worker.deactivate()
  }

  // No folder can take it: turning on is refused, and nothing is stored.
  const neither = sandbox('kanban-skill-b-', false)
  writeFileSync(join(neither.home, '.agents'), 'a file\n')
  const n = await mount(neither.cli, neither.store, neither.skills)
  assert.deepEqual(n.state, {
    on: false,
    problem: `${shownAt(neither.home, '.agents', 'skills')} or the folder above it is not a folder`,
    asked: false,
  })
  await assert.rejects(
    () => n.worker.request('kanban.setAgents', { on: true }),
    /leaves the skill alone/,
  )
  assert.ok(!(main.AGENTS_KEY in n.host.data().storage))
  await n.worker.deactivate()

  // A link that stays inside the home folder (dotfiles kept in ~/dotfiles) is fine.
  const dot = sandbox('kanban-skill-i-', false)
  mkdirSync(join(dot.home, 'dotfiles', 'claude'), { recursive: true })
  symlinkSync(join(dot.home, 'dotfiles', 'claude'), join(dot.home, '.claude'))
  const c = await mount(dot.cli, dot.store, dot.skills, chose('on'))
  assert.deepEqual(c.state, { on: true, problem: null, asked: true })
  assert.ok(existsSync(join(dot.home, 'dotfiles', 'claude', 'skills', 'agent-kanban', 'SKILL.md')))
  await c.worker.deactivate()
})

test("a symlink or a skill Agent Kanban did not write at the skill's path is never followed, written over or removed", async () => {
  const { top, home, store, skills, shared, cli } = sandbox('kanban-skill-l-')
  const gap = `Not written for ${CLAUDE}: ${shownAt(home, '.claude', 'skills', 'agent-kanban')} is a symlink`

  // The skill folder is a symlink: nothing is written through it.
  const target = join(home, 'target')
  mkdirSync(target)
  mkdirSync(skills)
  symlinkSync(target, join(skills, 'agent-kanban'))
  const a = await mount(cli, store, skills)
  assert.deepEqual(readdirSync(target), [])
  assert.ok(lstatSync(join(skills, 'agent-kanban')).isSymbolicLink())
  assert.deepEqual(a.state, { on: false, problem: null, gap, asked: false })
  // Turning on writes only the other folder's copy, and turning off removes only that one.
  assert.deepEqual(await a.worker.request('kanban.setAgents', { on: true }), {
    on: true,
    problem: null,
    gap,
    asked: true,
  })
  assert.ok(existsSync(join(shared, 'agent-kanban', 'SKILL.md')))
  assert.deepEqual(await a.worker.request('kanban.setAgents', { on: false }), {
    on: false,
    problem: null,
    gap,
    asked: true,
  })
  assert.equal(a.host.data().storage[main.AGENTS_KEY], 'off')
  assert.ok(!existsSync(join(shared, 'agent-kanban')))
  assert.deepEqual(readdirSync(target), [])
  assert.ok(lstatSync(join(skills, 'agent-kanban')).isSymbolicLink())
  await a.worker.deactivate()

  // SKILL.md is a symlink to a file elsewhere: that file keeps its text.
  rmSync(join(skills, 'agent-kanban'))
  mkdirSync(join(skills, 'agent-kanban'))
  const elsewhere = join(top, 'elsewhere.md')
  writeFileSync(elsewhere, 'mine\n')
  symlinkSync(elsewhere, join(skills, 'agent-kanban', 'SKILL.md'))
  const b = await mount(cli, store, skills)
  assert.equal(readFileSync(elsewhere, 'utf8'), 'mine\n')
  assert.ok(lstatSync(join(skills, 'agent-kanban', 'SKILL.md')).isSymbolicLink())
  assert.deepEqual(b.state, {
    on: false,
    problem: null,
    gap: `Not written for ${CLAUDE}: ${shownAt(home, '.claude', 'skills', 'agent-kanban', 'SKILL.md')} is a symlink`,
    asked: false,
  })
  await b.worker.deactivate()

  // A skill of the same name that someone else wrote.
  rmSync(join(skills, 'agent-kanban'), { recursive: true })
  mkdirSync(join(skills, 'agent-kanban'))
  writeFileSync(
    join(skills, 'agent-kanban', 'SKILL.md'),
    '---\nname: agent-kanban\n---\nsomeone else\n',
  )
  const c = await mount(cli, store, skills)
  assert.equal(
    readFileSync(join(skills, 'agent-kanban', 'SKILL.md'), 'utf8'),
    '---\nname: agent-kanban\n---\nsomeone else\n',
  )
  assert.deepEqual(c.state, {
    on: false,
    problem: null,
    gap: `Not written for ${CLAUDE}: ${shownAt(home, '.claude', 'skills', 'agent-kanban', 'SKILL.md')} is not Agent Kanban's skill`,
    asked: false,
  })
  await c.worker.request('kanban.setAgents', { on: false })
  assert.ok(existsSync(join(skills, 'agent-kanban', 'SKILL.md')))
  await c.worker.deactivate()
})

test('a copy agents still read in a folder Agent Kanban leaves alone is named with how to remove it, and is never written or removed', async () => {
  const stranded = (at: string, who: string, why: string) =>
    `The skill in ${at} is still read by ${who}, but Agent Kanban cannot update or remove it: ${why}. Delete that folder to remove it.`
  /** A home whose ~/.claude (and ~/.agents, with `agents`) links to a folder outside it that holds
   * an older copy of the skill, written before the move. */
  function moved(prefix: string, agents: boolean) {
    const s = sandbox(prefix, false)
    const old = marked(bodyOf(skillOf(s.store)), SKILL_VERSION - 1)
    const copies: string[] = []
    for (const top of agents ? ['.claude', '.agents'] : ['.claude']) {
      const out = join(s.top, 'outside', top)
      mkdirSync(join(out, 'skills', 'agent-kanban'), { recursive: true })
      writeFileSync(join(out, 'skills', 'agent-kanban', 'SKILL.md'), old)
      symlinkSync(out, join(s.home, top))
      copies.push(join(out, 'skills', 'agent-kanban', 'SKILL.md'))
    }
    return { ...s, old, copies }
  }

  // ~/.claude moved out of the home folder: its copy gets its own line, in every state of the
  // switch, and is neither refreshed nor removed.
  const m = moved('kanban-skill-s-', false)
  const claudeOut = stranded(
    shownAt(m.home, '.claude', 'skills', 'agent-kanban'),
    CLAUDE,
    `${shownAt(m.home, '.claude', 'skills')} is outside your home folder`,
  )
  const notFolder = (home: string) =>
    `${shownAt(home, '.agents', 'skills')} or the folder above it is not a folder`
  const a = await mount(m.cli, m.store, m.skills, chose('on'))
  assert.deepEqual(a.state, { on: true, problem: null, stranded: [claudeOut], asked: true })
  assert.ok(existsSync(join(m.shared, 'agent-kanban', 'SKILL.md')))
  assert.deepEqual(await a.worker.request('kanban.setAgents', { on: false }), {
    on: false,
    problem: null,
    stranded: [claudeOut],
    asked: true,
  })
  assert.ok(!existsSync(join(m.shared, 'agent-kanban')))
  assert.equal(readFileSync(m.copies[0], 'utf8'), m.old)
  await a.worker.deactivate()

  // No folder can take the skill: the copy is still named, and so is the other folder's problem.
  rmSync(join(m.home, '.agents'), { recursive: true })
  writeFileSync(join(m.home, '.agents'), 'a file\n')
  const b = await mount(m.cli, m.store, m.skills, chose('on'))
  assert.deepEqual(b.state, {
    on: false,
    problem: notFolder(m.home),
    gap: `Not written for ${OTHERS}: ${notFolder(m.home)}`,
    stranded: [claudeOut],
    asked: true,
  })
  assert.equal(readFileSync(m.copies[0], 'utf8'), m.old)
  await b.worker.deactivate()

  // Both folders moved out, each with a copy: one line for each.
  const both = moved('kanban-skill-t-', true)
  const c = await mount(both.cli, both.store, both.skills, chose('on'))
  assert.deepEqual(c.state, {
    on: false,
    problem: `${shownAt(both.home, '.claude', 'skills')} is outside your home folder`,
    stranded: [
      stranded(
        shownAt(both.home, '.claude', 'skills', 'agent-kanban'),
        CLAUDE,
        `${shownAt(both.home, '.claude', 'skills')} is outside your home folder`,
      ),
      stranded(
        shownAt(both.home, '.agents', 'skills', 'agent-kanban'),
        OTHERS,
        `${shownAt(both.home, '.agents', 'skills')} is outside your home folder`,
      ),
    ],
    asked: true,
  })
  for (const copy of both.copies) assert.equal(readFileSync(copy, 'utf8'), both.old)
  await c.worker.deactivate()

  // A symlink at the skill's path to a folder holding the skill.
  const l = sandbox('kanban-skill-k-')
  const kept = join(l.top, 'kept')
  mkdirSync(kept)
  writeFileSync(join(kept, 'SKILL.md'), skillOf(l.store))
  mkdirSync(l.skills)
  symlinkSync(kept, join(l.skills, 'agent-kanban'))
  const d = await mount(l.cli, l.store, l.skills)
  assert.deepEqual(d.state, {
    on: false,
    problem: null,
    stranded: [
      stranded(
        shownAt(l.home, '.claude', 'skills', 'agent-kanban'),
        CLAUDE,
        `${shownAt(l.home, '.claude', 'skills', 'agent-kanban')} is a symlink`,
      ),
    ],
    asked: false,
  })
  await d.worker.deactivate()

  // A link from Claude Code's folder to the copy in ~/.agents/skills, as skill managers make: its
  // agents read the copy Agent Kanban keeps, so no line names it, and turning off removes that copy.
  // The copy's folder is made first: a link made before its target exists is a file link on Windows,
  // which stat reads through but realpath refuses, so it would not be seen as the same copy.
  const s = sandbox('kanban-skill-v-')
  mkdirSync(s.skills)
  mkdirSync(join(s.shared, 'agent-kanban'), { recursive: true })
  symlinkSync(join(s.shared, 'agent-kanban'), join(s.skills, 'agent-kanban'))
  const e = await mount(s.cli, s.store, s.skills, chose('on'))
  assert.deepEqual(e.state, { on: true, problem: null, asked: true })
  assert.ok(existsSync(join(s.skills, 'agent-kanban', 'SKILL.md')))
  assert.deepEqual(await e.worker.request('kanban.setAgents', { on: false }), {
    on: false,
    problem: null,
    gap: `Not written for ${CLAUDE}: ${shownAt(s.home, '.claude', 'skills', 'agent-kanban')} is a symlink`,
    asked: true,
  })
  assert.ok(!existsSync(join(s.shared, 'agent-kanban')))
  assert.ok(lstatSync(join(s.skills, 'agent-kanban')).isSymbolicLink())
  await e.worker.deactivate()
})

test('with no stored choice a start writes nothing under the skills folder, and the panel is told it has not asked', async () => {
  const { store, skills, cli } = sandbox('kanban-skill-u-')
  const a = await mount(cli, store, skills)
  assert.deepEqual(a.state, { on: false, problem: null, asked: false })
  assert.ok(!existsSync(skills))
  // The launcher is written regardless.
  assert.ok(existsSync(launcherPath(store)))
  assert.deepEqual(a.host.data().storage, {})
  await a.worker.deactivate()
})

test('turning on writes the skill and stores the choice, and only then does a start refresh an unedited older copy', async () => {
  const { home, store, skills, shared, cli } = sandbox('kanban-skill-on-')
  const file = join(skills, 'agent-kanban', 'SKILL.md')
  const a = await mount(cli, store, skills)
  assert.deepEqual(await a.worker.request('kanban.setAgents', { on: true }), {
    on: true,
    problem: null,
    asked: true,
  })
  assert.equal(readFileSync(file, 'utf8'), skillOf(store))
  assert.equal(a.host.data().storage[main.AGENTS_KEY], 'on')
  await a.worker.deactivate()

  const current = skillOf(store)
  const older = marked(bodyOf(current).replace('Run ', 'Please run '), SKILL_VERSION - 1)
  writeFileSync(file, older)
  const b = await mount(cli, store, skills, a.host.data().storage)
  assert.equal(readFileSync(file, 'utf8'), current)
  await b.worker.deactivate()

  // An edited copy is kept even while the choice is on, and the panel is told where it is.
  const edited = `${bodyOf(marked(bodyOf(current), SKILL_VERSION - 1))}Mine.\n<!-- agent-kanban-skill ${SKILL_VERSION - 1} ${'0'.repeat(16)} -->\n`
  writeFileSync(file, edited)
  const c = await mount(cli, store, skills, chose('on'))
  assert.equal(readFileSync(file, 'utf8'), edited)
  assert.deepEqual(c.state.edited, [shownAt(home, '.claude', 'skills')])
  await c.worker.deactivate()
  // With both copies edited, the panel is told of each.
  const sharedFile = join(shared, 'agent-kanban', 'SKILL.md')
  writeFileSync(sharedFile, edited)
  const both = await mount(cli, store, skills, chose('on'))
  assert.deepEqual(both.state.edited, [
    shownAt(home, '.claude', 'skills'),
    shownAt(home, '.agents', 'skills'),
  ])
  await both.worker.deactivate()
  writeFileSync(sharedFile, current)

  // Turning off checks for an edited copy at the press, even one edited after the panel read the
  // state: it changes nothing, posts nothing and names the copy, and deletes it only with discard.
  writeFileSync(file, current)
  const d = await mount(cli, store, skills, chose('on'))
  assert.equal(d.state.edited, undefined)
  writeFileSync(file, edited)
  assert.deepEqual(await d.worker.request('kanban.setAgents', { on: false }), {
    on: true,
    problem: null,
    edited: [shownAt(home, '.claude', 'skills')],
    asked: true,
  })
  assert.equal(readFileSync(file, 'utf8'), edited)
  assert.equal(d.host.data().storage[main.AGENTS_KEY], 'on')
  assert.deepEqual(
    d.worker.posts.filter((p) => p.event === 'kanban.agents.changed'),
    [],
  )
  assert.deepEqual(await d.worker.request('kanban.setAgents', { on: false, discard: true }), {
    on: false,
    problem: null,
    asked: true,
  })
  assert.ok(!existsSync(file))
  assert.equal(d.host.data().storage[main.AGENTS_KEY], 'off')
  await d.worker.deactivate()
})

test('every kanban.setAgents answer is also posted as kanban.agents.changed, and a refused one posts nothing', async () => {
  const { store, skills, cli } = sandbox('kanban-skill-post-')
  const a = await mount(cli, store, skills)
  const posted = () => a.worker.posts.filter((p) => p.event === 'kanban.agents.changed')
  assert.deepEqual(posted(), [])
  const on = await a.worker.request('kanban.setAgents', { on: true })
  assert.deepEqual(
    posted().map((p) => p.payload),
    [on],
  )
  await a.worker.request('kanban.setAgents', { on: false })
  assert.deepEqual(
    posted().map((p) => p.payload),
    [on, { on: false, problem: null, asked: true }],
  )
  await assert.rejects(() => a.worker.request('kanban.setAgents', { on: 'yes' } as any))
  assert.equal(posted().length, 2)
  await a.worker.deactivate()
})

test('Not now stores off without writing, is kept across restarts, and the switch still turns it on', async () => {
  const { store, skills, cli } = sandbox('kanban-skill-r-')
  mkdirSync(join(skills, 'other'), { recursive: true })
  writeFileSync(join(skills, 'other', 'SKILL.md'), 'other\n')
  const a = await mount(cli, store, skills)
  assert.deepEqual(await a.worker.request('kanban.setAgents', { on: false }), {
    on: false,
    problem: null,
    asked: true,
  })
  assert.deepEqual(readdirSync(skills), ['other'])
  assert.equal(a.host.data().storage[main.AGENTS_KEY], 'off')
  await assert.rejects(
    () => a.worker.request('kanban.setAgents', { on: 'yes' } as any),
    /on must be true or false/,
  )
  await a.worker.deactivate()

  const b = await mount(cli, store, skills, a.host.data().storage)
  assert.deepEqual(b.state, { on: false, problem: null, asked: true })
  assert.deepEqual(readdirSync(skills), ['other'])
  assert.deepEqual(await b.worker.request('kanban.setAgents', { on: true }), {
    on: true,
    problem: null,
    asked: true,
  })
  assert.equal(readFileSync(join(skills, 'agent-kanban', 'SKILL.md'), 'utf8'), skillOf(store))
  assert.equal(b.host.data().storage[main.AGENTS_KEY], 'on')
  await b.worker.deactivate()

  // Turning off deletes only the skill; something else left in its folder stays, with the folder.
  // The copy in ~/.agents/skills goes too.
  writeFileSync(join(skills, 'agent-kanban', 'notes.txt'), 'kept\n')
  const shared = join(dirname(dirname(skills)), '.agents', 'skills')
  assert.ok(existsSync(join(shared, 'agent-kanban', 'SKILL.md')))
  const c = await mount(cli, store, skills, b.host.data().storage)
  await c.worker.request('kanban.setAgents', { on: false })
  assert.deepEqual(readdirSync(join(skills, 'agent-kanban')), ['notes.txt'])
  assert.deepEqual(readdirSync(skills).sort(), ['agent-kanban', 'other'])
  assert.deepEqual(readdirSync(shared), [])
  await c.worker.deactivate()
})

test('an Agent Kanban copy with no stored choice shows as on and is not refreshed; a stored removed counts as asked, and a copy still on disk shows as on', async () => {
  const { store, skills, cli } = sandbox('kanban-skill-x-')
  const file = join(skills, 'agent-kanban', 'SKILL.md')
  mkdirSync(join(skills, 'agent-kanban'), { recursive: true })
  const older = marked(bodyOf(skillOf(store)).replace('Run ', 'Please run '), SKILL_VERSION - 1)
  writeFileSync(file, older)
  const a = await mount(cli, store, skills)
  assert.deepEqual(a.state, { on: true, problem: null, asked: false })
  assert.equal(readFileSync(file, 'utf8'), older)
  await a.worker.deactivate()

  rmSync(join(skills, 'agent-kanban'), { recursive: true })
  const b = await mount(cli, store, skills, chose('removed'))
  assert.deepEqual(b.state, { on: false, problem: null, asked: true })
  assert.ok(!existsSync(join(skills, 'agent-kanban')))
  await b.worker.deactivate()

  // A copy still in place shows as on whatever the stored choice, and a start leaves it as it is.
  mkdirSync(join(skills, 'agent-kanban'))
  writeFileSync(file, older)
  for (const choice of ['removed', 'off']) {
    const c = await mount(cli, store, skills, chose(choice))
    assert.deepEqual(c.state, { on: true, problem: null, asked: true })
    assert.equal(readFileSync(file, 'utf8'), older)
    await c.worker.deactivate()
  }
})

test("with something else in one folder, the other folder's copy shows as on, is refreshed, and the switch turns it off and on", async () => {
  const p = sandbox('kanban-skill-p-')
  const ours = join(p.skills, 'agent-kanban', 'SKILL.md')
  const current = skillOf(p.store)
  mkdirSync(join(p.skills, 'agent-kanban'), { recursive: true })
  writeFileSync(ours, current)
  mkdirSync(join(p.shared, 'agent-kanban'), { recursive: true })
  writeFileSync(join(p.shared, 'agent-kanban', 'SKILL.md'), 'another tool\n')
  const gap = `Not written for ${OTHERS}: ${shownAt(p.home, '.agents', 'skills', 'agent-kanban', 'SKILL.md')} is not Agent Kanban's skill`
  const a = await mount(p.cli, p.store, p.skills)
  assert.deepEqual(a.state, { on: true, problem: null, gap, asked: false })
  assert.deepEqual(await a.worker.request('kanban.setAgents', { on: false }), {
    on: false,
    problem: null,
    gap,
    asked: true,
  })
  assert.equal(a.host.data().storage[main.AGENTS_KEY], 'off')
  assert.ok(!existsSync(join(p.skills, 'agent-kanban')))
  assert.equal(readFileSync(join(p.shared, 'agent-kanban', 'SKILL.md'), 'utf8'), 'another tool\n')
  assert.deepEqual(await a.worker.request('kanban.setAgents', { on: true }), {
    on: true,
    problem: null,
    gap,
    asked: true,
  })
  assert.equal(readFileSync(ours, 'utf8'), current)
  assert.equal(readFileSync(join(p.shared, 'agent-kanban', 'SKILL.md'), 'utf8'), 'another tool\n')
  await a.worker.deactivate()

  // A start with the choice stored on refreshes the copy it can.
  writeFileSync(ours, marked(bodyOf(current).replace('Run ', 'Please run '), SKILL_VERSION - 1))
  const b = await mount(p.cli, p.store, p.skills, chose('on'))
  assert.equal(readFileSync(ours, 'utf8'), current)
  assert.equal(readFileSync(join(p.shared, 'agent-kanban', 'SKILL.md'), 'utf8'), 'another tool\n')
  await b.worker.deactivate()
})

test('a worker given a store and no skills folder writes no skill', async () => {
  const { store, cli } = sandbox('kanban-skill-n-')
  const { worker, state } = await mount(cli, store, null)
  assert.deepEqual(state, { on: false, problem: 'no skills folder', asked: false })
  await assert.rejects(() => worker.request('kanban.setAgents', { on: true }), /no skills folder/)
  await worker.deactivate()
})

test("the skill's frontmatter is valid YAML and carries the description as written", () => {
  const front = /^---\n([\s\S]*?)\n---\n/.exec(skillText('/x/bin/kanban'))![1]
  const py = 'import sys, json, yaml; print(json.dumps(yaml.safe_load(sys.stdin.read())))'
  const r = spawnSync('python3', ['-I', '-c', py], { input: front, encoding: 'utf8' })
  if (r.status !== 0 && /No module named 'yaml'|ENOENT/.test(`${r.stderr}${r.error ?? ''}`)) return // no YAML parser here
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), { name: 'agent-kanban', description: SKILL_DESCRIPTION })
})
