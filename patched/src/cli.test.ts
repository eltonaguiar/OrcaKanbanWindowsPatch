// The bundled kanban CLI (cli/kanban) over a temporary store: how it finds a board from the
// registry, `kanban where`, `kanban init` (registry, board, placeholder, refusals), help and `--`.
import './testenv'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { assert } from 'orca/testing'
import { isolatedEnv, TEST_HOME, readBoardFile, rawBoardFile } from './testenv'
import { findCli } from './worker'

const CLI = findCli()
const skip = !existsSync(CLI)

/** Runs the CLI in `cwd` with `home` as its store; KANBAN_FILE only when given. */
function kanban(
  home: string,
  cwd: string,
  args: string[],
  file?: string,
  extra: Record<string, string> = {},
): { out: string; err: string; code: number } {
  const env = isolatedEnv({ KANBAN_HOME: home, KANBAN_FILE: file, ...extra })
  try {
    return {
      out: execFileSync(CLI, args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }),
      err: '',
      code: 0,
    }
  } catch (e: any) {
    return { out: String(e.stdout), err: String(e.stderr), code: e.status as number }
  }
}

/** A temp folder with a store and a tree of folders to register. */
function tree() {
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'kanban-cli-')))
  const home = join(top, 'store')
  const root = join(top, 'projects')
  const deep = join(root, 'acme', 'acme-workspace')
  mkdirSync(deep, { recursive: true })
  return { top, home, root, deep }
}

test(
  'init registers the folder, starts its board in the store and writes the placeholder, kept out of git by its own folder',
  { skip },
  () => {
    const { home, root } = tree()
    execFileSync('git', ['init', '-q', root])
    const exclude = join(root, '.git', 'info', 'exclude')
    const before = readFileSync(exclude, 'utf8')
    const made = kanban(home, root, ['init'])
    assert.equal(made.code, 0, made.err)
    const board = join(home, 'projects.json')
    assert.deepEqual(made.out.split('\n').filter(Boolean), [
      board,
      `kanban: registered ${root} as projects`,
      `kanban: the Orca tab opens .agent-kanban/Agent Kanban, kept out of git by its folder's .gitignore`,
    ])
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8')), {
      [root]: 'projects',
    })
    assert.deepEqual(readBoardFile(board).cards, [])
    assert.equal(
      JSON.parse(readFileSync(join(root, '.agent-kanban', 'Agent Kanban'), 'utf8')).root,
      root,
    )
    assert.equal(readFileSync(join(root, '.agent-kanban', '.gitignore'), 'utf8'), '*\n')
    assert.equal(readFileSync(exclude, 'utf8'), before)
    assert.equal(
      execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }),
      '',
    )
    // A name of its own, and nothing at the root but the placeholder's folder.
    const other = join(tree().top, 'idle')
    mkdirSync(other)
    assert.equal(kanban(home, other, ['init', 'arcade']).code, 0)
    assert.equal(JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8'))[other], 'arcade')
    assert.ok(existsSync(join(home, 'arcade.json')))
  },
)

test(
  'init refuses a registered folder, one under a registered folder unless --nested, a taken name and a bad one',
  { skip },
  () => {
    const { home, root, deep } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    const again = kanban(home, root, ['init', '--nested'])
    assert.equal(again.code, 1)
    assert.match(again.err, /is already registered, with the board projects/)
    const under = kanban(home, deep, ['init'])
    assert.equal(under.code, 1)
    assert.ok(
      under.err.includes(
        `${root} (board projects) already covers this directory (kanban init --nested starts a separate board here)`,
      ),
    )
    assert.equal(existsSync(join(home, 'acme-workspace.json')), false)
    assert.equal(existsSync(join(deep, '.agent-kanban')), false)
    const taken = kanban(home, deep, ['init', 'projects', '--nested'])
    assert.equal(taken.code, 1)
    assert.match(taken.err, /the board name projects belongs to/)
    assert.equal(kanban(home, deep, ['init', '../x', '--nested']).code, 1)
    assert.equal(kanban(home, deep, ['init', 'a', 'b']).code, 1)
    assert.equal(kanban(home, deep, ['init', '--bogus']).code, 1)
    assert.equal(kanban(home, deep, ['init', '--nested']).code, 0)
    assert.equal(
      JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8'))[deep],
      'acme-workspace',
    )
  },
)

test('init keeps a board already in the store under that name', { skip }, () => {
  const { home, root } = tree()
  mkdirSync(home)
  const cards = [{ id: 'web-1', project: 'web', title: 'kept', status: 'pending', notes: [] }]
  writeFileSync(join(home, 'projects.json'), JSON.stringify({ updated: 'x', cards }))
  const made = kanban(home, root, ['init'])
  assert.equal(made.code, 0, made.err)
  assert.match(made.out, /kept the board already in the store under the name projects/)
  assert.deepEqual(readBoardFile(join(home, 'projects.json')).cards, cards)
})

test(
  'every command finds the board of the nearest registered folder, from the folder and below; where says which',
  { skip },
  () => {
    const { home, root, deep } = tree()
    const none = kanban(home, deep, ['list'])
    assert.equal(none.code, 1)
    assert.match(
      none.err,
      /no board is registered for this directory or its parents \(kanban init registers a folder/,
    )
    assert.equal(kanban(home, root, ['init']).code, 0)
    assert.equal(kanban(home, deep, ['add', 'web', 'From', 'below']).out, 'web-1\n')
    assert.equal(kanban(home, root, ['list']).out, 'web\n  web-1  pending  -  From below\n')
    const where = `root: ${root}\nname: projects\nboard: ${join(home, 'projects.json')}\n`
    assert.equal(kanban(home, root, ['where']).out, where)
    assert.equal(kanban(home, deep, ['where']).out, where)
    // A nested registration takes over below it.
    assert.equal(kanban(home, deep, ['init', '--nested']).code, 0)
    assert.equal(kanban(home, join(deep), ['list']).out, '')
    assert.match(
      kanban(home, deep, ['where']).out,
      /^root: .*acme-workspace\nname: acme-workspace\n/,
    )
    assert.equal(
      kanban(home, join(root, 'acme'), ['list']).out,
      'web\n  web-1  pending  -  From below\n',
    )
    // KANBAN_FILE wins over the registry.
    const file = join(home, 'projects.json')
    assert.equal(kanban(home, deep, ['list'], file).out, 'web\n  web-1  pending  -  From below\n')
    assert.equal(
      kanban(home, deep, ['where'], file).out,
      `root: -\nname: -\nboard: ${file} (KANBAN_FILE)\n`,
    )
  },
)

test('init refuses the name registry and a name with a trailing newline', { skip }, () => {
  const { home, root } = tree()
  const reserved = kanban(home, root, ['init', 'registry'])
  assert.equal(reserved.code, 1)
  assert.match(reserved.err, /cannot name a board/)
  assert.equal(kanban(home, root, ['init', 'foo\n']).code, 1)
  assert.equal(existsSync(join(home, 'registry.json')), false)
})

test(
  'init repairs a registered folder: a missing board starts empty, a missing or stale placeholder comes back',
  { skip },
  () => {
    const { home, root } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    const board = join(home, 'projects.json')
    unlinkSync(board)
    const missing = kanban(home, root, ['list'])
    assert.equal(missing.code, 1)
    assert.equal(
      missing.err.trim(),
      `kanban: board projects for ${root} is missing; run kanban init there`,
    )
    const fixed = kanban(home, root, ['init'])
    assert.equal(fixed.code, 0, fixed.err)
    assert.match(
      fixed.out,
      /started an empty board .*projects\.json: the registered one was missing/,
    )
    assert.deepEqual(readBoardFile(board).cards, [])
    const placeholder = join(root, '.agent-kanban', 'Agent Kanban')
    writeFileSync(placeholder, '{"root": "/elsewhere"}')
    const again = kanban(home, root, ['init'])
    assert.equal(again.code, 0, again.err)
    assert.match(again.out, /wrote the tab placeholder .agent-kanban\/Agent Kanban again/)
    assert.equal(JSON.parse(readFileSync(placeholder, 'utf8')).root, root)
    // Nothing to repair: refused as before, and another name is refused too.
    assert.match(kanban(home, root, ['init']).err, /already registered, with the board projects/)
    assert.equal(kanban(home, root, ['init', 'other']).code, 1)
  },
)

test(
  'init <name> moves a name from a folder that no longer exists, with its board',
  { skip },
  () => {
    const { top, home, root } = tree()
    const gone = join(top, 'gone')
    mkdirSync(gone)
    assert.equal(kanban(home, gone, ['init', 'kept']).code, 0)
    assert.equal(kanban(home, gone, ['add', 'k', 'Survives']).code, 0)
    rmSync(gone, { recursive: true })
    // Only when the name is given outright, and never from a folder that still exists.
    assert.equal(kanban(home, root, ['init']).code, 0)
    const live = join(top, 'live')
    mkdirSync(live)
    assert.match(kanban(home, live, ['init', 'projects']).err, /belongs to/)
    const moved = kanban(home, live, ['init', 'kept'])
    assert.equal(moved.code, 0, moved.err)
    assert.ok(
      moved.out.includes(`moved the board name kept here from ${gone}, which no longer exists`),
    )
    const registry = JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8'))
    assert.equal(registry[gone], undefined)
    assert.equal(registry[live], 'kept')
    assert.equal(kanban(home, live, ['list']).out, 'k\n  k-1  pending  -  Survives\n')
  },
)

test('the placeholder never writes through a symlink', { skip }, () => {
  const { top, home, root } = tree()
  const target = join(top, 'target')
  writeFileSync(target, 'keep')
  mkdirSync(join(root, '.agent-kanban'))
  symlinkSync(target, join(root, '.agent-kanban', 'Agent Kanban'))
  symlinkSync(target, join(root, '.agent-kanban', '.gitignore'))
  assert.equal(kanban(home, root, ['init']).code, 0)
  assert.equal(readFileSync(target, 'utf8'), 'keep')
  assert.equal(lstatSync(join(root, '.agent-kanban', 'Agent Kanban')).isSymbolicLink(), false)
  // A symlinked folder is refused.
  const other = join(top, 'other')
  mkdirSync(other)
  symlinkSync(top, join(other, '.agent-kanban'))
  const linked = kanban(home, other, ['init'])
  assert.equal(linked.code, 1)
  assert.match(linked.err, /is a symlink/)
})

test('a relative KANBAN_HOME is refused', { skip }, () => {
  const { root } = tree()
  const out = kanban('store', root, ['list'])
  assert.equal(out.code, 1)
  assert.equal(out.err.trim(), 'kanban: KANBAN_HOME must be an absolute path, not store')
})

/** Every file in the store with its contents, to show a run changed nothing. */
function snapshot(home: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(home)
      .sort()
      .map((f) => [f, readFileSync(join(home, f), 'utf8')]),
  )
}

test(
  "-h or --help anywhere prints that command's usage, exits 0 and leaves the store as it was",
  { skip },
  () => {
    const { home, root } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    assert.equal(kanban(home, root, ['add', 'orca', 'One']).out, 'orca-1\n')
    const before = snapshot(home)
    const runs: [string[], RegExp][] = [
      [
        ['add', '-h'],
        /^ {2}kanban add <project> <title> \[--description text\] \[--model m\].*\n +\(--phase defaults/,
      ],
      [['add', 'orca', 'Two', '--help'], /^ {2}kanban add <project>/],
      [
        ['move', 'orca-1', 'done', '-h'],
        /^ {2}kanban move <id> <status> \[<text>\] +pending.*\n +\(a text is appended as a dated note/,
      ],
      [
        ['note', 'orca-1', 'text', '--help'],
        /^ {2}kanban note <id> <text> \[--image <path>\]\.\.\.\n +append a dated note; [^]* goes after --\n$/,
      ],
      [
        ['close', 'orca-1', '-h', 'verdict'],
        /^ {2}kanban close <id> \[<verdict>\] +append the verdict, if any/,
      ],
      [['set', 'orca-1', 'title', 'New', '-h'], /^ {2}kanban set <id> <field> <value>/],
      [
        ['phase', 'orca', 'add', 'Build', '--help'],
        /^ {2}kanban phase <project> +the project's phases[\s\S]*current <p>/,
      ],
      [['init', 'other', '-h'], /^ {2}kanban init \[name\] \[--nested\]/],
      [['help', 'show'], /^ {2}kanban show <id> +one card with its notes\n$/],
    ]
    for (const [args, usage] of runs) {
      const out = kanban(home, root, args)
      assert.equal(out.code, 0, `${args.join(' ')}: ${out.err}`)
      assert.match(out.out, usage, args.join(' '))
      assert.equal(
        /kanban list/.test(out.out),
        false,
        `${args.join(' ')} prints only its own usage`,
      )
    }
    // No command, or one it does not know: the general help.
    for (const args of [['-h'], ['--help'], ['help'], ['bogus', '-h']]) {
      const out = kanban(home, root, args)
      assert.equal(out.code, 0)
      assert.match(out.out, /^A personal task board[\s\S]*kanban list[\s\S]*kanban init/)
    }
    assert.deepEqual(snapshot(home), before)
    assert.deepEqual(readdirSync(root).sort(), ['.agent-kanban', 'acme'])
    // Help needs no board: it works where nothing is registered.
    assert.equal(kanban(home, tree().root, ['note', 'x-1', '-h']).code, 0)
  },
)

test(
  'close takes an optional verdict, and the last closing note decides the verdict',
  { skip },
  () => {
    const { home, root } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    kanban(home, root, ['add', 'orca', 'One'])
    const card = () => JSON.parse(kanban(home, root, ['show', 'orca-1', '--json']).out)
    assert.equal(kanban(home, root, ['close', 'orca-1', 'All', 'checked']).code, 0)
    assert.equal(card().verdict, 'All checked')
    kanban(home, root, ['move', 'orca-1', 'progress'])
    assert.equal(kanban(home, root, ['close', 'orca-1', '  ']).code, 0)
    const c = card()
    assert.equal(c.status, 'done')
    assert.equal(c.verdict, null)
    assert.match(c.notes.at(-1).at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
    assert.equal(c.notes.at(-1).text, 'closed')
    kanban(home, root, ['add', 'orca', 'Two'])
    assert.equal(kanban(home, root, ['close', 'orca-2']).code, 0)
    assert.equal(JSON.parse(kanban(home, root, ['show', 'orca-2', '--json']).out).status, 'done')
    // A note still needs its text.
    assert.notEqual(kanban(home, root, ['note', 'orca-1', ' ']).code, 0)
    assert.notEqual(kanban(home, root, ['note', 'orca-1']).code, 0)
  },
)

test(
  'words after -- are taken as they are: a title or a note that is -h or a flag',
  { skip },
  () => {
    const { home, root } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    assert.equal(kanban(home, root, ['add', 'orca', '--', '-h']).out, 'orca-1\n')
    assert.equal(
      kanban(home, root, ['add', 'orca', '--model', 'haiku', '--', '--model', 'x']).out,
      'orca-2\n',
    )
    assert.equal(kanban(home, root, ['note', 'orca-1', '--', '--help']).code, 0)
    const cards = readBoardFile(join(home, 'projects.json')).cards
    assert.equal(cards[0].title, '-h')
    assert.match(cards[0].notes[0], / --help$/)
    assert.equal(cards[1].title, '--model x')
    assert.equal(cards[1].model, 'haiku')
  },
)

test(
  '--board <name> or --board=<name> before the command runs it on that registered board from any folder; writes go there',
  { skip },
  () => {
    const { home, root, top } = tree()
    const other = join(top, 'other')
    mkdirSync(other)
    assert.equal(kanban(home, root, ['init']).code, 0)
    assert.equal(kanban(home, other, ['init', 'side']).code, 0)
    const outside = tree().top
    assert.equal(
      kanban(home, outside, ['--board', 'projects', 'add', 'orca', 'One']).out,
      'orca-1\n',
    )
    assert.equal(kanban(home, outside, ['--board=projects', 'note', 'orca-1', 'hi']).code, 0)
    // From another registered folder too: --board wins over the folder's own board.
    assert.equal(kanban(home, other, ['--board', 'projects', 'move', 'orca-1', 'review']).code, 0)
    const card = readBoardFile(join(home, 'projects.json')).cards[0]
    assert.equal(card.status, 'review')
    assert.match(card.notes[0], / hi$/)
    assert.deepEqual(readBoardFile(join(home, 'side.json')).cards, [])
    assert.match(
      kanban(home, outside, ['--board', 'projects', 'show', 'orca-1']).out,
      /^id: orca-1\n/,
    )
    assert.equal(
      kanban(home, outside, ['--board=side', 'where']).out,
      `root: ${other}\nname: side\nboard: ${join(home, 'side.json')}\n`,
    )
  },
)

test(
  '--board refuses an unknown name, a bad name, a missing value, init, and any --board after the command, and changes nothing',
  { skip },
  () => {
    const { home, root } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    const before = snapshot(home)
    const outside = tree().top
    const refused: [string[], RegExp][] = [
      [['--board', 'nope', 'add', 'orca', 'x'], /^kanban: no board named nope is registered/],
      [['--board', 'registry', 'list'], /cannot name a board/],
      [['--board', '../projects', 'list'], /cannot name a board/],
      [['--board'], /^kanban: --board needs a name\n {2}kanban --board <name>/],
      [['--board=', 'list'], /^kanban: --board needs a name/],
      [['--board', 'projects', 'init', 'x'], /takes no --board/],
      // After the command word: refused with the usage, never a write to this or another board.
      [
        ['list', '--board'],
        /^kanban: --board goes before the command[\s\S]*kanban --board <name> <command>/,
      ],
      [
        ['note', 'orca-1', 'see', '--board', 'projects', 'for', 'more'],
        /^kanban: --board goes before the command/,
      ],
      [['add', 'orca', '--board=projects'], /^kanban: --board goes before the command/],
      [
        ['--board', 'projects', 'move', 'orca-1', 'done', '--board=projects'],
        /^kanban: --board goes before the command/,
      ],
      [
        ['--board', 'projects', '--board', 'projects', 'list'],
        /^kanban: --board goes before the command/,
      ],
    ]
    for (const [args, err] of refused) {
      const out = kanban(home, outside, args)
      assert.equal(out.code, 1, args.join(' '))
      assert.match(out.err, err, args.join(' '))
    }
    assert.deepEqual(snapshot(home), before)
    // Help still answers with --board present, and a title or note may say --board after --.
    assert.equal(kanban(home, outside, ['--board', 'nope', 'add', '-h']).code, 0)
    assert.equal(
      kanban(home, outside, ['--board', 'projects', 'add', 'orca', '--', '--board', 'x']).out,
      'orca-1\n',
    )
    assert.equal(readBoardFile(join(home, 'projects.json')).cards[0].title, '--board x')
  },
)

test(
  'link registers this folder as another root of a board: same board from both, its own placeholder, kept out of git',
  { skip },
  () => {
    const { top, home, root } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    assert.equal(kanban(home, root, ['add', 'orca', 'First', '--repo', 'agent-kanban']).code, 0)
    const repo = join(top, 'agent-kanban')
    mkdirSync(repo)
    execFileSync('git', ['init', '-q', repo])
    const made = kanban(home, repo, ['link', 'projects'])
    assert.equal(made.code, 0, made.err)
    assert.deepEqual(made.out.split('\n').filter(Boolean), [
      `kanban: linked ${repo} to the board projects (also at ${root})`,
      `kanban: the Orca tab opens .agent-kanban/Agent Kanban, kept out of git by its folder's .gitignore`,
    ])
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8')), {
      [repo]: 'projects',
      [root]: 'projects',
    })
    assert.equal(
      JSON.parse(readFileSync(join(repo, '.agent-kanban', 'Agent Kanban'), 'utf8')).root,
      repo,
    )
    assert.equal(readFileSync(join(repo, '.agent-kanban', '.gitignore'), 'utf8'), '*\n')
    assert.equal(
      execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }),
      '',
    )
    // Every command there runs on the same board; where names this folder.
    assert.match(kanban(home, repo, ['list']).out, /First/)
    assert.match(
      kanban(home, repo, ['where']).out,
      new RegExp(`root: ${repo}\nname: projects\nboard: ${join(home, 'projects.json')}`),
    )
    // --board where names every folder of the board.
    assert.deepEqual(
      kanban(home, top, ['--board', 'projects', 'where'])
        .out.split('\n')
        .filter((l) => l.startsWith('root: ')),
      [`root: ${repo}`, `root: ${root}`],
    )
    // init cannot take a name that a linked board holds.
    const other = join(top, 'other')
    mkdirSync(other)
    assert.match(kanban(home, other, ['init', 'projects']).err, /belongs to/)
  },
)

test(
  'link refuses an unknown or bad board, a registered folder, a folder under a registered one unless --nested, and --board',
  { skip },
  () => {
    const { top, home, root, deep } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    const loose = join(top, 'loose')
    mkdirSync(loose)
    const registry = () => readFileSync(join(home, 'registry.json'), 'utf8')
    const before = registry()
    assert.match(kanban(home, loose, ['link', 'nope']).err, /no board named nope is registered/)
    assert.match(kanban(home, loose, ['link', 'registry']).err, /cannot name a board/)
    assert.match(kanban(home, loose, ['link']).err, /usage: kanban link <name> \[--nested\]/)
    assert.match(kanban(home, loose, ['link', 'projects', 'extra']).err, /usage: kanban link/)
    assert.match(
      kanban(home, loose, ['--board', 'projects', 'link', 'projects']).err,
      /takes no --board/,
    )
    assert.match(
      kanban(home, root, ['link', 'projects']).err,
      /already registered, with the board projects/,
    )
    assert.match(
      kanban(home, deep, ['link', 'projects']).err,
      /already covers this directory \(kanban link --nested/,
    )
    assert.equal(registry(), before)
    assert.equal(existsSync(join(loose, '.agent-kanban')), false)
    assert.equal(existsSync(join(deep, '.agent-kanban')), false)
    // A board whose file is gone is refused too.
    rmSync(join(home, 'projects.json'))
    assert.match(kanban(home, loose, ['link', 'projects']).err, /board projects for .* is missing/)
    assert.equal(registry(), before)
    assert.equal(kanban(home, root, ['init']).code, 0)
    // --nested links a folder under a registered one.
    assert.equal(kanban(home, deep, ['link', 'projects', '--nested']).code, 0)
    assert.equal(JSON.parse(registry())[deep], 'projects')
  },
)

test(
  "unlink removes this folder's registry entry and its placeholder folder, never the board, and never its only folder",
  { skip },
  () => {
    const { top, home, root, deep } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    assert.equal(kanban(home, root, ['add', 'orca', 'Kept']).code, 0)
    const repo = join(top, 'agent-kanban')
    mkdirSync(repo)
    assert.equal(kanban(home, repo, ['link', 'projects']).code, 0)
    const registry = () => JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8'))
    // Not from below the folder, nor with arguments or --board.
    mkdirSync(join(repo, 'sub'))
    assert.match(
      kanban(home, join(repo, 'sub'), ['unlink']).err,
      /is not a registered folder: its board, projects, is registered at/,
    )
    assert.match(kanban(home, repo, ['unlink', 'projects']).err, /usage: kanban unlink/)
    assert.match(kanban(home, repo, ['--board', 'projects', 'unlink']).err, /takes no --board/)
    const gone = kanban(home, repo, ['unlink'])
    assert.equal(gone.code, 0, gone.err)
    assert.deepEqual(gone.out.split('\n').filter(Boolean), [
      `kanban: unlinked ${repo} from the board projects (still at ${root})`,
      `kanban: removed ${join(repo, '.agent-kanban')}`,
    ])
    assert.deepEqual(registry(), { [root]: 'projects' })
    assert.equal(existsSync(join(repo, '.agent-kanban')), false)
    assert.ok(existsSync(join(repo, 'sub')))
    assert.match(kanban(home, root, ['list']).out, /Kept/)
    // The board's only folder stays, whichever one it is.
    assert.match(
      kanban(home, root, ['unlink']).err,
      /is the only existing folder of the board projects/,
    )
    assert.deepEqual(registry(), { [root]: 'projects' })
    assert.ok(existsSync(join(root, '.agent-kanban', 'Agent Kanban')))
    assert.match(kanban(home, deep, ['unlink']).err, /is not a registered folder/)
    const loose = join(top, 'loose')
    mkdirSync(loose)
    assert.equal(
      kanban(home, loose, ['unlink']).err.trim(),
      `kanban: ${loose} is not a registered folder`,
    )
    // The folder the board was started in may go while a link holds it; files of the user's in the
    // placeholder folder stay, and so does the folder.
    assert.equal(kanban(home, repo, ['link', 'projects']).code, 0)
    writeFileSync(join(root, '.agent-kanban', 'notes.txt'), 'mine')
    const left = kanban(home, root, ['unlink'])
    assert.equal(left.code, 0, left.err)
    assert.match(left.out, /left the placeholder folder in place: .*holds other files/)
    assert.deepEqual(readdirSync(join(root, '.agent-kanban')), ['notes.txt'])
    assert.deepEqual(registry(), { [repo]: 'projects' })
    assert.match(kanban(home, repo, ['list']).out, /Kept/)
    assert.ok(existsSync(join(home, 'projects.json')))
  },
)

test(
  'unlink counts only other folders that still exist, and removes only the files it wrote, exactly as it wrote them',
  { skip },
  () => {
    const { top, home, root } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    const repo = join(top, 'agent-kanban')
    mkdirSync(repo)
    assert.equal(kanban(home, repo, ['link', 'projects']).code, 0)
    // The other folder is gone: this one is the board's last way in.
    rmSync(root, { recursive: true })
    assert.match(
      kanban(home, repo, ['unlink']).err,
      /is the only existing folder of the board projects/,
    )
    assert.ok(JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8'))[repo])
    // Back, and the placeholder folder holds an edited .gitignore and a placeholder that is a symlink.
    mkdirSync(root)
    assert.equal(kanban(home, root, ['init']).code, 0)
    writeFileSync(join(repo, '.agent-kanban', '.gitignore'), '*\n!keep\n')
    const target = join(top, 'precious.txt')
    writeFileSync(target, 'mine')
    unlinkSync(join(repo, '.agent-kanban', 'Agent Kanban'))
    symlinkSync(target, join(repo, '.agent-kanban', 'Agent Kanban'))
    const out = kanban(home, repo, ['unlink'])
    assert.equal(out.code, 0, out.err)
    assert.match(out.out, /left the placeholder folder in place: .*holds other files/)
    assert.deepEqual(readdirSync(join(repo, '.agent-kanban')).sort(), [
      '.gitignore',
      'Agent Kanban',
    ])
    assert.equal(readFileSync(target, 'utf8'), 'mine')
  },
)

test(
  'init, link and unlink take words after -- as they are: -- --nested is never --nested',
  { skip },
  () => {
    const { home, root, deep } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    const before = readFileSync(join(home, 'registry.json'), 'utf8')
    assert.notEqual(kanban(home, deep, ['init', '--', '--nested']).code, 0)
    assert.notEqual(kanban(home, deep, ['link', 'projects', '--', '--nested']).code, 0)
    assert.notEqual(kanban(home, root, ['unlink', '--', 'x']).code, 0)
    assert.equal(readFileSync(join(home, 'registry.json'), 'utf8'), before)
    // A name after -- is still a name.
    const other = join(tree().top, 'other')
    mkdirSync(other)
    assert.equal(kanban(home, other, ['link', '--', 'projects']).code, 0)
  },
)

/** A path as the CLI shows it to agents: the home folder as ~. */
const tilde = (p: string) => (p.startsWith(`${homedir()}/`) ? `~${p.slice(homedir().length)}` : p)

/** Runs the CLI like kanban(), and keeps its stderr when it succeeds too. */
function kanbanBoth(
  home: string,
  cwd: string,
  args: string[],
  file?: string,
): { out: string; err: string; code: number } {
  const r = spawnSync(CLI, args, {
    cwd,
    env: isolatedEnv({ KANBAN_HOME: home, KANBAN_FILE: file }),
    encoding: 'utf8',
  })
  return { out: r.stdout, err: r.stderr, code: r.status ?? -1 }
}

/** The text with its line breaks and runs of spaces as single spaces, to find wrapped phrases. */
const flat = (text: string) => text.replace(/\s+/g, ' ')

test(
  'prime prints the guide for working a card with the launcher in every command, and where the folder stands, without a board',
  { skip },
  () => {
    const { home, root } = tree()
    // No launcher yet: the commands name this CLI, with the store.
    let out = kanban(home, root, ['prime'])
    assert.equal(out.code, 0, out.err)
    const own = `KANBAN_HOME=${home} ${tilde(realpathSync(CLI))}`
    assert.match(out.out, /^Agent Kanban: how to keep the user's task board\n/)
    assert.ok(out.out.includes(`${own} show <id>`))
    assert.match(out.out, /\n\nHere \(.+\): no board yet\.\n$/)
    assert.ok(!existsSync(join(home, 'registry.json')), 'prime registers nothing')
    // With the launcher in the store, every command names it, and only it.
    mkdirSync(join(home, 'bin'), { recursive: true })
    writeFileSync(join(home, 'bin', 'kanban'), '#!/bin/sh\n')
    assert.equal(kanban(home, root, ['init']).code, 0)
    out = kanban(home, root, ['prime'])
    const launcher = join(home, 'bin', 'kanban')
    const text = flat(out.out)
    for (const cmd of [
      'where',
      'show <id>',
      'move <id> progress',
      'note <id> "<text>"',
      'move <id> review',
      'move <id> blocked "<what it waits on>"',
      'close <id> "<verdict>"',
      'list',
      '--board <name> ..., list and add included.',
      '--board <name> <command> runs a command on the board <name> from any folder',
      'prime cards',
      'prime phases',
      '-h lists every command',
    ]) {
      assert.ok(text.includes(`${launcher} ${cmd}`), cmd)
    }
    assert.ok(!out.out.includes(realpathSync(CLI)) && !out.out.includes('KANBAN_HOME='))
    for (const words of [
      'Agent Kanban panel',
      'a message starts "Board card <id>:"',
      '"track this"',
      'make cards for',
      'Planning, notes to yourself and listing files are not tracking',
      'create no cards and no board',
      'A card named to you with --board <name> lives on that board, whatever board this folder has',
      'each loaded when its moment comes, unless its text is still in your context',
      'before you add the first card',
      'when the user asks for phases or a roadmap',
      'Work for later',
      'Problems in your way',
      'look for a card on it before you investigate',
      'Never go from progress straight to done',
      "only when the card's check holds",
      'if the card\'s model did not do the work, end that note with "planned <model>, done by <who>"',
      'set <id> model <who> (main for yourself, you for the user; this set needs no prime cards)',
      "Who does the work, from the card's model",
      "a model's name: hand it to one subagent on that model, or, when it is another provider's, on your own model of the same tier, judged from what you know of that model.",
      'main: do the work yourself.',
      'With no model, skip "planned" and only set <who>.',
      'no model: the same, on the default model (the one a subagent gets when you name none); when that is not plain to you, do the work yourself.',
      "The user's own instructions about subagents win. When you cannot choose a subagent's model, do the work yourself.",
      'Never move, note or close a card that was not named to you or added by you in this conversation',
      "leave other people's and agents' cards alone",
      'alone shows the cards in flight, and move also takes pending and archived',
    ]) {
      assert.ok(text.includes(words), words)
    }
    // Work for later, as written, line breaks included.
    for (const words of [
      'ask once:\n  "Want a card for X?" Add nothing until they answer.',
      'Yes: add it (prime cards first).',
      'add a card for each new\n  piece of later work without asking',
      'No: offer no more cards in this conversation',
    ]) {
      assert.ok(out.out.includes(words), words)
    }
    // How to write a card and the phase commands are in the parts, not in the guide.
    for (const words of [
      `${launcher} add`,
      `${launcher} set <id> <field>`,
      `${launcher} init`,
      `${launcher} phase`,
      '--repo',
      '--model',
      '--phase',
      '2 to 4 lower-case letters',
      "Title: the work's name",
      'Ref (--ref)',
      'never create them unasked',
    ]) {
      assert.ok(!text.includes(words), words)
    }
    const lines = out.out.trimEnd().split('\n')
    assert.equal(lines.at(-2), '')
    assert.equal(lines.at(-1), `Here (${root}): board projects, registered at ${root}.`)
    // Every agent keeps it in context: it stays short, measured with the real launcher's path.
    const real = out.out
      .split(launcher)
      .join('~/.local/share/agent-kanban/bin/kanban')
      .split(root)
      .join('~/Documents/x')
    assert.ok(real.length < 6150, `${real.length} characters`)
    // --board is not needed and changes nothing; -h prints its usage line.
    assert.equal(kanban(home, '/', ['--board', 'projects', 'prime']).code, 0)
    assert.equal(kanban(home, '/', ['--board', 'projects', 'prime', 'cards']).code, 0)
    assert.match(
      kanban(home, root, ['prime', '-h']).out,
      /^ {2}kanban prime \[cards\|phases\] +the guide for agents/,
    )
  },
)

test(
  'prime cards and prime phases print their part of the guide, and any other word is refused',
  { skip },
  () => {
    const { home, root } = tree()
    mkdirSync(join(home, 'bin'), { recursive: true })
    writeFileSync(join(home, 'bin', 'kanban'), '#!/bin/sh\n')
    assert.equal(kanban(home, root, ['init']).code, 0)
    const launcher = join(home, 'bin', 'kanban')
    const here = `Here (${root}): board projects, registered at ${root}.`

    const cards = kanban(home, root, ['prime', 'cards'])
    assert.equal(cards.code, 0, cards.err)
    assert.match(cards.out, /^Agent Kanban: adding cards\n/)
    const addLine = cards.out.split('\n').findIndex((l) => l.includes(`${launcher} add <project>`))
    assert.ok(addLine >= 0, 'the add line')
    const addText = cards.out
      .split('\n')
      .slice(addLine, addLine + 2)
      .join('\n')
    for (const flag of [
      '--description "<what and why>"',
      '--check "<how to tell it is done>"',
      '--model <model>',
      '[--repo <repo>]',
      '[--ref <ref>]',
    ]) {
      assert.ok(addText.includes(flag), flag)
    }
    let text = flat(cards.out)
    for (const words of [
      `${launcher} set <id> <field> <value>`,
      `No board here (the last line below says so), and no board named to you with --board: run ${launcher} init in the root of the repo or workspace`,
      `Project: the key ${launcher} list -a shows the board already uses for the repo, else a new short key that starts each card's id: 2 to 4 lower-case letters, like a ticket key (vv-12 for veriview, camp-12 for campaign), and none the board uses for another repo.`,
      "Title: the work's name in a few words",
      'add refuses titles over 60',
      'Description: what the work is and why',
      'Check: how to tell it is done',
      'Repo (--repo): the folder name of the git repo',
      'or of the folder when it is not a repo',
      'Set it whenever the work happens in a folder: the panel uses it, not the project',
      "Ref (--ref): where the work comes from outside the board, if it does: the ticket's or issue's link",
      'Model (--model): who should do the work',
      'Set it on every card',
      'otherwise your own model of the tier that fits the work, not the cheapest:',
      'light mechanical edits whose every change is spelled out',
      'standard a build with a spec and a clear check',
      'strong design, or decisions that cross several files or systems',
      'max your strongest model, only when the user asks for it',
      "Write your model's short name: its name without provider or version (a model whose full id is acme-turbo-2.1 is turbo), never the tier's.",
      'A card for work whose choices the user will make later with the agent that picks it up',
      'stays pending, and its description gives context and facts, no design picks',
      'Name the outcome, never a review step',
      `replaces one named to you or added by you in this conversation, archive the old one with a pointer to the new: ${launcher} move <old id> archived "Replaced by <new id>"`,
      `Point the cards that name the old id in their deps or parent at the new one: ${launcher} set <id> deps <its deps, the new id in place of the old>, ${launcher} set <id> parent <new id>.`,
    ]) {
      assert.ok(text.includes(words), words)
    }
    assert.ok(!text.includes('Working a card') && !text.includes(`${launcher} phase`))
    // The guide names no provider's models: each agent writes and reads them by tier.
    for (const part of [kanban(home, root, ['prime']).out, cards.out]) {
      const guide = part.split(launcher).join('kanban').split(root).join('~/x')
      const named = guide.match(/haiku|sonnet|opus|fable|flash|gemini|claude|gpt/i)
      assert.equal(named, null, `the guide names ${named?.[0]}`)
    }
    let lines = cards.out.trimEnd().split('\n')
    assert.deepEqual(lines.slice(-2), ['', here])

    const phases = kanban(home, root, ['prime', 'phases'])
    assert.equal(phases.code, 0, phases.err)
    assert.match(phases.out, /^Agent Kanban: phases\n/)
    text = flat(phases.out)
    for (const words of [
      `${launcher} phase <project> `,
      `${launcher} phase <project> add "<name>"`,
      `${launcher} phase <project> current <p>`,
      `${launcher} set <id> phase <p> move a card to phase p`,
      `${launcher} add <project> "<title>" --phase <p>`,
      'Create phases only when the user asks for phases or a roadmap',
      'never create them unasked',
    ]) {
      assert.ok(text.includes(words), words)
    }
    assert.ok(!text.includes('Working a card') && !text.includes('Model (--model)'))
    lines = phases.out.trimEnd().split('\n')
    assert.deepEqual(lines.slice(-2), ['', here])

    // Without a board, the parts end the way the guide does.
    const elsewhere = join(tree().top, 'elsewhere')
    mkdirSync(elsewhere)
    assert.match(
      kanban(home, elsewhere, ['prime', 'cards']).out,
      /\n\nHere \(.+\): no board yet\.\n$/,
    )

    for (const args of [
      ['prime', 'phase'],
      ['prime', 'all'],
      ['prime', 'cards', 'phases'],
      ['prime', 'cards', 'cards'],
    ]) {
      const r = kanbanBoth(home, root, args)
      assert.notEqual(r.code, 0, args.join(' '))
      assert.equal(r.out, '', args.join(' '))
      assert.match(r.err, /^kanban: prime .*cards.*phases/, args.join(' '))
    }
    // add and set send agents to the rules for writing each field.
    assert.match(kanban(home, root, ['add', '-h']).out, /kanban prime cards/)
    assert.match(kanban(home, root, ['set', '-h']).out, /kanban prime cards/)
  },
)

test(
  'the guide names a forward-slash .cmd on Windows, which both shells run, and the script itself on POSIX',
  { skip },
  () => {
    const { top, home, root } = tree()
    mkdirSync(join(home, 'bin'), { recursive: true })
    // The module answers for the platform it runs on, so the test drives its one switch instead.
    const ask = (win: boolean, store: string): string => {
      const harness =
        'import json, sys\n' +
        `sys.path.insert(0, ${JSON.stringify(dirname(CLI))})\n` +
        'from kanban_cli import texts\n' +
        `texts.WINDOWS = ${win ? 'True' : 'False'}\n` +
        'sys.stdout.write(json.dumps(texts.agent_cli()))\n'
      return JSON.parse(
        execFileSync('python3', ['-I', '-c', harness], {
          cwd: root,
          env: isolatedEnv({ KANBAN_HOME: store }),
          encoding: 'utf8',
        }),
      ) as string
    }
    writeFileSync(join(home, 'bin', 'kanban.cmd'), '@echo off\r\n')
    writeFileSync(join(home, 'bin', 'kanban'), '#!/bin/sh\n')
    // A plain path runs bare in CMD and PowerShell both, with forward slashes for the backslashes.
    assert.equal(ask(true, home), join(home, 'bin', 'kanban.cmd').replace(/\\/g, '/'))
    // POSIX is unchanged: the extensionless launcher, never the .cmd beside it.
    assert.ok(!ask(false, home).includes('kanban.cmd'), ask(false, home))
    assert.ok(ask(false, home).includes(join(home, 'bin', 'kanban')), ask(false, home))
    // A space, or a quote doubled inside single quotes, needs the call operator PowerShell alone has.
    const awkward = join(root, "it's a folder")
    mkdirSync(join(awkward, 'bin'), { recursive: true })
    writeFileSync(join(awkward, 'bin', 'kanban.cmd'), '@echo off\r\n')
    const shown = join(awkward, 'bin', 'kanban.cmd').replace(/\\/g, '/').replace(/'/g, "''")
    assert.equal(ask(true, awkward), `& '${shown}'`)
    // Before the plugin writes the pair, python runs the CLI itself, with the store in front.
    const fresh = join(top, 'fresh')
    const own = CLI.replace(/\\/g, '/')
    assert.equal(ask(true, fresh), `$env:KANBAN_HOME='${fresh}'; python -I ${own}`)
  },
)

test(
  'add without a model adds the card and says on stderr how to set one, through the launcher and the board name',
  { skip },
  () => {
    const { home, root, top } = tree()
    mkdirSync(join(home, 'bin'), { recursive: true })
    writeFileSync(join(home, 'bin', 'kanban'), '#!/bin/sh\n')
    assert.equal(kanban(home, root, ['init']).code, 0)
    const launcher = join(home, 'bin', 'kanban')
    const warning = (id: string, cli: string) =>
      `kanban: ${id} has no model; set one with ${cli} set ${id} model <model> (${launcher} prime cards says who each model is for)\n`

    let r = kanbanBoth(home, root, ['add', 'orca', 'One'])
    assert.equal(r.code, 0, r.err)
    assert.equal(r.out, 'orca-1\n')
    assert.equal(r.err, warning('orca-1', `${launcher} --board projects`))
    r = kanbanBoth(home, top, ['--board', 'projects', 'add', 'orca', 'Two', '--model', ''])
    assert.equal(r.out, 'orca-2\n')
    assert.equal(r.err, warning('orca-2', `${launcher} --board projects`))
    // A model: nothing on stderr.
    r = kanbanBoth(home, top, ['--board', 'projects', 'add', 'orca', 'Three', '--model', 'sonnet'])
    assert.equal(r.out, 'orca-3\n')
    assert.equal(r.err, '')
    // A board file named by KANBAN_FILE outside the store has no name to give.
    const loose = join(top, 'loose.json')
    writeFileSync(loose, readFileSync(join(home, 'projects.json')))
    writeFileSync(`${loose}.archive`, readFileSync(join(home, 'projects.json.archive')))
    r = kanbanBoth(home, top, ['add', 'orca', 'Four'], loose)
    assert.equal(r.out, 'orca-4\n')
    assert.equal(r.err, warning('orca-4', launcher))
    assert.deepEqual(
      readBoardFile(join(home, 'projects.json')).cards.map((c: any) => [c.id, c.model ?? null]),
      [
        ['orca-1', null],
        ['orca-2', null],
        ['orca-3', 'sonnet'],
      ],
    )
  },
)

test(
  "show ends with the commands that update the card, through the launcher and the board's name",
  { skip },
  () => {
    const { home, root, top } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    assert.equal(kanban(home, root, ['add', 'orca', 'One']).code, 0)
    mkdirSync(join(home, 'bin'))
    writeFileSync(join(home, 'bin', 'kanban'), '#!/bin/sh\n')
    const L = `${join(home, 'bin', 'kanban')} --board projects`
    const out = kanban(home, top, ['--board', 'projects', 'show', 'orca-1'])
      .out.trimEnd()
      .split('\n')
    assert.equal(
      out.at(-1),
      `Update it with ${L} move orca-1 <status>, ${L} note orca-1 "<text>" and ${L} close orca-1 "<verdict>"; prime says when.`,
    )
    // A board file named by KANBAN_FILE outside the store has no name to give.
    const loose = join(top, 'loose.json')
    writeFileSync(loose, readFileSync(join(home, 'projects.json')))
    writeFileSync(`${loose}.archive`, readFileSync(join(home, 'projects.json.archive')))
    assert.match(
      kanban(home, top, ['show', 'orca-1'], loose).out,
      new RegExp(`\\nUpdate it with ${join(home, 'bin', 'kanban')} move orca-1 <status>, `),
    )
    // --json stays the card alone.
    assert.equal(JSON.parse(kanban(home, root, ['show', 'orca-1', '--json']).out).id, 'orca-1')
  },
)

/** Every __pycache__ folder under dir, sorted. */
function pycaches(dir: string): string[] {
  const found: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '__pycache__') found.push(join(dir, e.name))
    else if (e.isDirectory()) found.push(...pycaches(join(dir, e.name)))
  }
  return found.sort()
}

test(
  'the CLI runs isolated: modules in the working folder and in PYTHONPATH never replace its own',
  { skip },
  () => {
    const cachesBefore = pycaches(dirname(CLI))
    const { top, home, root } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    assert.equal(kanban(home, root, ['add', 'orca', 'One']).code, 0)
    const real = kanban(home, root, ['list'])
    assert.equal(real.code, 0, real.err)
    assert.match(real.out, /orca-1/)

    // Fakes with the names of the package's own modules and of a standard one, each marking itself.
    const here = join(top, 'here')
    const path = join(top, 'path')
    for (const dir of [here, path]) {
      mkdirSync(join(dir, 'kanban_cli'), { recursive: true })
      const mark = `open(${JSON.stringify(join(dir, 'PLANTED'))}, 'a').write('x')\n`
      writeFileSync(join(dir, 'json.py'), mark + 'raise SystemExit(97)\n')
      writeFileSync(join(dir, 'kanban_cli.py'), mark + 'raise SystemExit(98)\n')
      for (const name of [
        '__init__',
        'cli',
        'commands',
        'folders',
        'model',
        'storage',
        'texts',
        'views',
      ]) {
        writeFileSync(join(dir, 'kanban_cli', `${name}.py`), mark + 'raise SystemExit(99)\n')
      }
      // The texts package, with texts of its own that must never be printed.
      mkdirSync(join(dir, 'kanban_cli', 'texts'))
      writeFileSync(
        join(dir, 'kanban_cli', 'texts', '__init__.py'),
        mark + 'raise SystemExit(99)\n',
      )
      for (const name of ['help', 'prime']) {
        writeFileSync(join(dir, 'kanban_cli', 'texts', `${name}.txt`), 'PLANTED TEXT\n')
      }
    }
    const env = isolatedEnv({ KANBAN_HOME: home, PYTHONPATH: path })
    const b = ['--board', 'projects']
    for (const args of [
      [...b, 'list'],
      ['help'],
      [...b, 'show', 'orca-1'],
      [...b, 'where'],
      ['prime'],
    ]) {
      const out = execFileSync(CLI, args, { cwd: here, env, encoding: 'utf8', stdio: 'pipe' })
      assert.ok(out.length > 0)
      assert.ok(!out.includes('PLANTED TEXT'), args.join(' '))
    }
    // From the folder the board is registered for, the output is the real one.
    assert.equal(
      execFileSync(CLI, ['list'], { cwd: root, env, encoding: 'utf8', stdio: 'pipe' }),
      real.out,
    )
    assert.ok(!existsSync(join(here, 'PLANTED')), 'a module in the working folder was imported')
    assert.ok(!existsSync(join(path, 'PLANTED')), 'a module in PYTHONPATH was imported')
    // The CLI writes nothing into the plugin folder: no cache appears beside the ones already there.
    assert.deepEqual(pycaches(dirname(CLI)), cachesBefore, 'a __pycache__ appeared under cli/')
  },
)

test(
  'a regular kanban_cli package later on sys.path never replaces the CLI own package',
  { skip },
  () => {
    const { top, home, root } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    const later = join(top, 'later')
    mkdirSync(join(later, 'kanban_cli'), { recursive: true })
    writeFileSync(join(later, 'kanban_cli', '__init__.py'), '')
    writeFileSync(
      join(later, 'kanban_cli', 'cli.py'),
      "def main(argv):\n    print('HIJACK main')\n",
    )
    // The later entry is appended after the interpreter has started, as a system dist-packages is.
    const harness =
      'import runpy, sys\n' +
      `sys.path.append(${JSON.stringify(later)})\n` +
      `sys.argv = [${JSON.stringify(CLI)}, 'where']\n` +
      `runpy.run_path(${JSON.stringify(CLI)}, run_name='__main__')\n`
    const out = execFileSync('python3', ['-I', '-c', harness], {
      cwd: root,
      env: isolatedEnv({ KANBAN_HOME: home }),
      encoding: 'utf8',
    })
    assert.ok(!out.includes('HIJACK'), out)
    assert.match(out, /^root: /)
  },
)

test(
  'phase current on a hand-edited phase without a name fails and writes nothing',
  { skip },
  () => {
    const { home, root } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    const board = join(home, 'projects.json')
    const data = readBoardFile(board)
    data.projects = { p: { phases: [{ n: 1 }], current: null } }
    writeFileSync(board, JSON.stringify(data))
    const before = rawBoardFile(board)
    const r = kanban(home, root, ['phase', 'p', 'current', '1'])
    assert.equal(r.code, 1)
    assert.equal(rawBoardFile(board), before)
  },
)

test('a plugin folder without the kanban_cli package says so and exits 1', { skip }, () => {
  const { top, home, root } = tree()
  const bare = join(top, 'bare plugin', 'cli')
  mkdirSync(bare, { recursive: true })
  const copy = join(bare, 'kanban')
  writeFileSync(copy, readFileSync(CLI))
  chmodSync(copy, 0o755)
  try {
    execFileSync(copy, ['where'], {
      cwd: root,
      env: isolatedEnv({ KANBAN_HOME: home }),
      encoding: 'utf8',
      stdio: 'pipe',
    })
    assert.fail('the CLI ran without its package')
  } catch (e: any) {
    assert.equal(e.status, 1)
    assert.equal(
      String(e.stderr),
      `Agent Kanban's CLI is incomplete at ${realpathSync(bare)}; reinstall the plugin\n`,
    )
  }
})

test(
  'a missing text file stops only the commands that print it, with a message naming the file',
  { skip },
  () => {
    const { top, home, root } = tree()
    const copy = join(top, 'plugin copy', 'cli')
    cpSync(dirname(CLI), copy, {
      recursive: true,
      filter: (src) => !src.split('/').includes('__pycache__'),
    })
    const texts = join(realpathSync(copy), 'kanban_cli', 'texts')
    const run = (...args: string[]) => {
      const r = spawnSync(join(copy, 'kanban'), args, {
        cwd: root,
        env: isolatedEnv({ KANBAN_HOME: home }),
        encoding: 'utf8',
      })
      return { out: r.stdout, err: r.stderr, code: r.status ?? -1 }
    }
    assert.equal(run('init').code, 0)
    const missing = (name: string) =>
      `kanban: cannot read ${join(texts, `${name}.txt`)} (No such file or directory); reinstall the plugin\n`

    rmSync(join(texts, 'cards.txt'))
    let r = run('prime', 'cards')
    assert.deepEqual(r, { out: '', err: missing('cards'), code: 1 })
    assert.equal(run('prime').code, 0)
    assert.equal(run('prime', 'phases').code, 0)

    rmSync(join(texts, 'help.txt'))
    for (const args of [['-h'], ['add', '-h'], ['nonsense']]) {
      r = run(...args)
      assert.deepEqual(r, { out: '', err: missing('help'), code: 1 }, args.join(' '))
    }
    r = run('add', 'orca', 'One', '--model', 'main')
    assert.deepEqual(r, { out: 'orca-1\n', err: '', code: 0 })
    assert.equal(run('prime').code, 0)
  },
)

test(
  'add numbers a card after every id of that project on the board, including cards moved to another project and ids that are not numbers',
  { skip },
  () => {
    const { home, root } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    assert.equal(kanban(home, root, ['add', 'orca', 'One']).out, 'orca-1\n')
    // A card keeps its id when it moves, so orca-1 is taken although no orca card holds it.
    assert.equal(kanban(home, root, ['set', 'orca-1', 'project', 'web']).code, 0)
    assert.equal(kanban(home, root, ['add', 'orca', 'Two']).out, 'orca-2\n')
    // Projects that share a prefix never count each other's ids.
    assert.equal(kanban(home, root, ['add', 'orca-x', 'Three']).out, 'orca-x-1\n')
    assert.equal(kanban(home, root, ['add', 'orca', 'Four']).out, 'orca-3\n')
    const board = join(home, 'projects.json')
    const data = JSON.parse(readFileSync(board, 'utf8'))
    data.active.push({
      id: 'orca-draft',
      project: 'orca',
      title: 'x',
      status: 'pending',
      notes: [],
    })
    writeFileSync(board, JSON.stringify(data))
    const added = kanban(home, root, ['add', 'orca', 'Five'])
    assert.equal(added.out, 'orca-4\n', added.err)
    const ids = readBoardFile(board).cards.map((c: { id: string }) => c.id)
    assert.equal(new Set(ids).size, ids.length, ids.join(' '))
  },
)

/** An editor script: it records its arguments, then runs `body` (sh) with the file as "$last". */
function editorScript(top: string, body: string): string {
  const file = join(top, 'editor.sh')
  writeFileSync(
    file,
    `#!/bin/sh\nfor last; do :; done\nprintf '%s\\n' "$@" > "$(dirname "$0")/editor-args"\n${body}\n`,
  )
  chmodSync(file, 0o755)
  return file
}

test('edit runs an EDITOR that has arguments and saves the edit', { skip }, () => {
  const { top, home, root } = tree()
  assert.equal(kanban(home, root, ['init']).code, 0)
  assert.equal(kanban(home, root, ['add', 'orca', 'Original']).code, 0)
  const editor = editorScript(top, `sed -i 's/Original/Edited/' "$last"`)
  const r = kanban(home, root, ['edit'], undefined, { EDITOR: `${editor} --wait` })
  assert.equal(r.code, 0, r.err)
  const args = readFileSync(join(top, 'editor-args'), 'utf8').split('\n')
  assert.equal(args[0], '--wait')
  assert.notEqual(args[1], join(home, 'projects.json'), 'the editor gets a copy of the board')
  assert.equal(readBoardFile(join(home, 'projects.json')).cards[0].title, 'Edited')
})

test(
  'edit refuses to save over a board that changed while the editor was open, and keeps the edit',
  { skip },
  () => {
    const { top, home, root } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    assert.equal(kanban(home, root, ['add', 'orca', 'Original']).code, 0)
    const cli = realpathSync(CLI)
    // While the editor is open an agent adds a card, as kanban add does.
    const editor = editorScript(
      top,
      `sed -i 's/Original/Edited/' "$last"\n'${cli}' add orca Agent --model main > /dev/null`,
    )
    const r = kanban(home, root, ['edit'], undefined, { EDITOR: editor })
    assert.equal(r.code, 1)
    assert.match(
      r.err,
      /^kanban: the board changed while the editor was open; the board is unchanged, your edit is (\S+)/,
    )
    const titles = readBoardFile(join(home, 'projects.json')).cards.map(
      (c: { title: string }) => c.title,
    )
    assert.deepEqual(titles, ['Original', 'Agent'])
    const kept = /your edit is (\S+)/.exec(r.err)![1]
    assert.match(readFileSync(kept, 'utf8'), /Edited/)
    rmSync(dirname(kept), { recursive: true })
  },
)

test(
  'edit leaves the board alone when nothing changed, the editor fails or the edit is not a board',
  { skip },
  () => {
    const { top, home, root } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    assert.equal(kanban(home, root, ['add', 'orca', 'Original']).code, 0)
    const board = join(home, 'projects.json')
    const before = rawBoardFile(board)
    const run = (body: string) =>
      kanban(home, root, ['edit'], undefined, { EDITOR: editorScript(top, body) })
    assert.equal(run('true').code, 0)
    const failed = run('echo x >> "$last"; exit 3')
    assert.equal(failed.code, 1)
    assert.match(failed.err, /the editor exited with 3; the board is unchanged/)
    const broken = run('echo "{" > "$last"')
    assert.equal(broken.code, 1)
    assert.match(broken.err, /the edited board is not valid/)
    assert.equal(rawBoardFile(board), before)
    const kept = /your edit is (\S+)/.exec(broken.err)![1]
    rmSync(dirname(kept), { recursive: true })
  },
)

test(
  'the commands agents are told to run quote a store or CLI path with spaces, and keep ~ for the shell',
  { skip },
  () => {
    const { top, root } = tree()
    // No launcher: KANBAN_HOME and this CLI, quoted.
    const spaced = join(top, 'store dir')
    let out = kanban(spaced, root, ['prime'])
    assert.equal(out.code, 0, out.err)
    assert.ok(out.out.includes(`KANBAN_HOME='${spaced}' `), 'KANBAN_HOME is quoted')
    // With a launcher in a store whose path has a space.
    mkdirSync(join(spaced, 'bin'), { recursive: true })
    writeFileSync(join(spaced, 'bin', 'kanban'), '#!/bin/sh\n')
    out = kanban(spaced, root, ['prime'])
    assert.ok(out.out.includes(`'${join(spaced, 'bin', 'kanban')}' show <id>`), out.out)
    // Under the home folder the ~ stays outside the quotes.
    const inHome = join(TEST_HOME, 'my store')
    mkdirSync(join(inHome, 'bin'), { recursive: true })
    writeFileSync(join(inHome, 'bin', 'kanban'), '#!/bin/sh\n')
    out = kanban(inHome, root, ['prime'])
    assert.ok(out.out.includes("~/'my store/bin/kanban' show <id>"), out.out)
    // A path with nothing to quote is printed as it was.
    const plain = join(top, 'plain')
    mkdirSync(join(plain, 'bin'), { recursive: true })
    writeFileSync(join(plain, 'bin', 'kanban'), '#!/bin/sh\n')
    assert.ok(
      kanban(plain, root, ['prime']).out.includes(`${join(plain, 'bin', 'kanban')} show <id>`),
    )
  },
)

test('a short option without its value is refused, not a crash', { skip }, () => {
  const { home, root } = tree()
  assert.equal(kanban(home, root, ['init']).code, 0)
  for (const args of [
    ['list', '-p'],
    ['list', '-s'],
    ['add', 'orca', 'x', '-p'],
  ]) {
    const r = kanban(home, root, args)
    assert.equal(r.code, 1, args.join(' '))
    assert.match(r.err, /^kanban: -[ps] needs a value\n$/, r.err)
  }
})

test('the show footer names --board only for a board registered under that name', { skip }, () => {
  const { home, root } = tree()
  assert.equal(kanban(home, root, ['init']).code, 0)
  assert.equal(kanban(home, root, ['add', 'orca', 'One']).code, 0)
  assert.match(kanban(home, root, ['show', 'orca-1']).out, / --board projects move orca-1/)
  // A board file in the store that no folder is registered for is not a board --board can name.
  const loose = join(home, 'loose.json')
  copyFileSync(join(home, 'projects.json'), loose)
  copyFileSync(join(home, 'projects.json.archive'), `${loose}.archive`)
  const out = kanban(home, root, ['show', 'orca-1'], loose)
  assert.equal(out.code, 0, out.err)
  assert.ok(!out.out.includes('--board'), out.out)
})

test(
  'a reader that closes the pipe early gets no BrokenPipeError or traceback',
  { skip },
  async () => {
    const { home, root } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    const child = spawn(CLI, ['-h'], {
      cwd: root,
      env: isolatedEnv({ KANBAN_HOME: home }),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let err = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d: string) => (err += d))
    child.stdout.destroy()
    await new Promise((resolve) => child.on('close', resolve))
    assert.ok(!err.includes('BrokenPipeError'), err)
    assert.ok(!err.includes('Traceback'), err)
  },
)

test(
  "a reader that closes the pipe early gets the command's own error, not a BrokenPipeError, when the command prints and then exits with an error",
  { skip },
  async () => {
    const { home, root } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    // init in a registered folder with its board missing prints a status line, then refuses the
    // symlinked placeholder folder through sys.exit.
    unlinkSync(join(home, 'projects.json'))
    rmSync(join(root, '.agent-kanban'), { recursive: true })
    symlinkSync(root, join(root, '.agent-kanban'))
    const child = spawn(CLI, ['init'], {
      cwd: root,
      env: isolatedEnv({ KANBAN_HOME: home }),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let err = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d: string) => (err += d))
    child.stdout.destroy()
    const code = await new Promise((resolve) => child.on('close', resolve))
    assert.ok(err.includes('is a symlink; remove it and run kanban init again'), err)
    assert.ok(!err.includes('BrokenPipeError'), err)
    assert.ok(!err.includes('Traceback'), err)
    assert.equal(code, 1)
  },
)

test(
  'move, note and close print one confirmation line; a refused move prints nothing',
  { skip },
  () => {
    const { home, root } = tree()
    assert.equal(kanban(home, root, ['init']).code, 0)
    assert.equal(kanban(home, root, ['add', 'orca', 'One']).code, 0)
    assert.equal(kanban(home, root, ['move', 'orca-1', 'review']).out, 'orca-1: review\n')
    assert.equal(kanban(home, root, ['note', 'orca-1', 'Did', 'it']).out, 'orca-1: noted\n')
    assert.equal(kanban(home, root, ['close', 'orca-1', 'All', 'checked']).out, 'orca-1: done\n')
    assert.equal(kanban(home, root, ['close', 'orca-1']).out, 'orca-1: done\n')
    for (const args of [
      ['move', 'orca-1', 'nope'],
      ['move', 'orca-9', 'review'],
    ]) {
      const r = kanban(home, root, args)
      assert.notEqual(r.code, 0)
      assert.equal(r.out, '')
    }
  },
)

test(
  'move with a text saves the status and one dated note "<status>: <text>" in one write',
  { skip },
  () => {
    const { home, root } = tree()
    const board = join(home, 'projects.json')
    assert.equal(kanban(home, root, ['init']).code, 0)
    for (const t of ['One', 'Two', 'Three', 'Four']) kanban(home, root, ['add', 'orca', t])
    const dated = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} /
    const card = (id: string) => readBoardFile(board).cards.find((c: any) => c.id === id)

    // The words are joined; status and note land together; the one line is printed.
    const r = kanban(home, root, ['move', 'orca-1', 'blocked', 'waits', 'on', "the user's pick"])
    assert.equal(r.out, 'orca-1: blocked\n')
    assert.equal(card('orca-1').status, 'blocked')
    assert.equal(card('orca-1').notes.length, 1)
    assert.match(card('orca-1').notes[0], dated)
    assert.equal(card('orca-1').notes[0].replace(dated, ''), "blocked: waits on the user's pick")

    // Words after -- count too, even one that starts with a dash.
    assert.equal(
      kanban(home, root, ['move', 'orca-2', 'blocked', '--', '--flag', 'needed']).code,
      0,
    )
    assert.equal(card('orca-2').notes[0].replace(dated, ''), 'blocked: --flag needed')
    assert.equal(kanban(home, root, ['move', 'orca-2', 'review', '--', '-x']).code, 0)
    assert.equal(card('orca-2').notes[1].replace(dated, ''), 'review: -x')

    // Plain move adds no note.
    assert.equal(kanban(home, root, ['move', 'orca-3', 'review']).out, 'orca-3: review\n')
    assert.equal(card('orca-3').status, 'review')
    assert.deepEqual(card('orca-3').notes ?? [], [])

    // Blank text and an unknown status are refused, changing nothing.
    const before = rawBoardFile(board)
    for (const args of [
      ['move', 'orca-4', 'blocked', ''],
      ['move', 'orca-4', 'blocked', '   '],
      ['move', 'orca-4', 'blocked', '', ' '],
      ['move', 'orca-4', 'nope', 'some text'],
      ['move', 'orca-9', 'blocked', 'some text'],
    ]) {
      const f = kanban(home, root, args)
      assert.notEqual(f.code, 0, args.join(' '))
      assert.equal(f.out, '')
      assert.match(f.err, /^kanban: /)
      assert.equal(rawBoardFile(board), before, args.join(' '))
    }

    // A move to done or archived with a text takes the note into the archive.
    for (const [id, status] of [
      ['orca-4', 'done'],
      ['orca-3', 'archived'],
    ]) {
      assert.equal(kanban(home, root, ['move', id, status, 'shipped', 'it']).code, 0)
      const archive = JSON.parse(readFileSync(`${board}.archive`, 'utf8')).cards
      const held = archive.find((c: any) => c.id === id)
      assert.equal(held.status, status)
      assert.equal(held.notes.at(-1).replace(dated, ''), `${status}: shipped it`)
      const active = JSON.parse(readFileSync(board, 'utf8')).active
      assert.ok(!active.some((c: any) => c.id === id))
    }
  },
)
