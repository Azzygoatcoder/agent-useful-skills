import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem'
import { apply, AgentUsefulSkillsProvider } from '../index.mjs'

const control = () => ({ signal: new AbortController().signal, invalidate() {} })

function context({ failRegistration = false } = {}) {
  const disposers = []
  const warnings = []
  let registrations = 0
  return {
    logger: { warn: (message) => warnings.push(message) },
    get: () => undefined,
    on: () => () => {},
    effect: (create) => { const dispose = create(); disposers.push(dispose); return dispose },
    skills: { registerProvider: (create) => {
      registrations += 1
      create(control())
      if (failRegistration) throw new Error('registry unavailable')
      return () => {}
    } },
    dispose: () => { for (const dispose of disposers.splice(0).reverse()) dispose() },
    registrations: () => registrations,
    warnings,
  }
}

test('mounting is idempotent per context, not per module', () => {
  const first = context()
  const second = context()
  try {
    apply(first)
    apply(first)
    apply(second)
    assert.equal(first.registrations(), 1)
    assert.equal(second.registrations(), 1)
  } finally { first.dispose(); second.dispose() }
})

test('registration failures surface and do not poison a later retry', () => {
  const ctx = context({ failRegistration: true })
  try {
    assert.throws(() => apply(ctx), /registry unavailable/)
    assert.throws(() => apply(ctx), /registry unavailable/)
    assert.equal(ctx.registrations(), 2)
  } finally { ctx.dispose() }
})

test('disposing one context keeps the other mount idempotent and permits remount', () => {
  const first = context()
  const second = context()
  try {
    apply(first)
    apply(second)
    first.dispose()
    apply(second)
    assert.equal(second.registrations(), 1)
    apply(first)
    assert.equal(first.registrations(), 2)
  } finally { first.dispose(); second.dispose() }
})

test('discovery failures remain incomplete so the host can retry', async (t) => {
  const ctx = context()
  const provider = new AgentUsefulSkillsProvider(ctx, control())
  t.mock.method(FileSystemSkillProvider.prototype, 'list', async () => { throw new Error('temporary read failure') })
  assert.deepEqual(await provider.list({}), { candidates: [], complete: false })
  assert.match(ctx.warnings[0], /temporary read failure/)
})

test('discovery cancellation propagates to the caller', async (t) => {
  const provider = new AgentUsefulSkillsProvider(context(), control())
  const controller = new AbortController()
  const reason = new Error('request cancelled')
  controller.abort(reason)
  t.mock.method(FileSystemSkillProvider.prototype, 'list', async () => { throw reason })
  await assert.rejects(provider.list({ signal: controller.signal }), (error) => error === reason)
})

test('manual-only skills are loadable without joining the model catalog', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'aus-manual-'))
  const savedHome = process.env.DSH_HOME
  const savedAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = temp
  process.env.DSH_AGENTS_HOME = join(temp, 'agents')
  try {
    const provider = new AgentUsefulSkillsProvider(context(), control())
    const out = await provider.list({ cwd: temp })
    const candidate = out.candidates.find((item) => item.name === 'using-superpowers')
    assert.ok(candidate, 'manual-only skill must remain registered')
    assert.equal(candidate.invocation.modelInvocable, false)
    assert.equal(candidate.invocation.userInvocable, true)
    assert.ok((await provider.get(candidate, {})).content.includes('## The Rule'))
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    if (savedAgents === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = savedAgents
    await rm(temp, { recursive: true, force: true })
  }
})

test('local and project copies keep priority, including nested worktrees', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'aus-override-'))
  const savedHome = process.env.DSH_HOME
  const savedAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = join(temp, 'user')
  process.env.DSH_AGENTS_HOME = join(temp, 'agents')
  const project = join(temp, 'project')
  const cwd = join(project, 'nested')
  try {
    await mkdir(cwd, { recursive: true })
    // Git worktrees use a .git file instead of a .git directory.
    await writeFile(join(project, '.git'), 'gitdir: ../worktree-metadata')
    const roots = [
      join(process.env.DSH_HOME, 'skills'), join(process.env.DSH_AGENTS_HOME, 'skills'),
      join(project, '.dsh', 'skills'), join(project, '.agents', 'skills'),
    ]
    for (const root of roots) {
      const directory = join(root, 'paper-reading')
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'SKILL.md'), '---\nname: paper-reading\ndescription: Local paper-reading override.\n---\nLocal body.')
      const provider = new AgentUsefulSkillsProvider(context(), control())
      assert.equal((await provider.list({ cwd })).candidates.some((item) => item.name === 'paper-reading'), false, root)
      await rm(directory, { recursive: true })
      assert.equal((await provider.list({ cwd })).candidates.some((item) => item.name === 'paper-reading'), true, root)
    }
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    if (savedAgents === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = savedAgents
    await rm(temp, { recursive: true, force: true })
  }
})

test('invalid or differently named local files do not hide the packaged fallback', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'aus-invalid-override-'))
  const savedHome = process.env.DSH_HOME
  const savedAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = temp
  process.env.DSH_AGENTS_HOME = join(temp, 'agents')
  try {
    const directory = join(temp, 'skills', 'storage-analyzer')
    await mkdir(directory, { recursive: true })
    const provider = new AgentUsefulSkillsProvider(context(), control())
    for (const content of [
      'not YAML',
      '---\nname: other-skill\ndescription: A differently named local skill.\n---\nLocal body.',
    ]) {
      await writeFile(join(directory, 'SKILL.md'), content)
      assert.equal((await provider.list({ cwd: temp })).candidates.some((item) => item.name === 'storage-analyzer'), true)
    }
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    if (savedAgents === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = savedAgents
    await rm(temp, { recursive: true, force: true })
  }
})

test('local parser failures keep fallback visible and discovery incomplete', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'aus-local-failure-'))
  const savedHome = process.env.DSH_HOME
  const savedAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = temp
  process.env.DSH_AGENTS_HOME = join(temp, 'agents')
  try {
    const directory = join(temp, 'skills', 'storage-analyzer')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), 'temporarily locked file')
    t.mock.method(FileSystemSkillProvider.prototype, 'list', async () => [{ name: 'storage-analyzer' }])
    t.mock.method(FileSystemSkillProvider.prototype, 'get', async () => { throw Object.assign(new Error('busy skill'), { code: 'EBUSY' }) })
    const provider = new AgentUsefulSkillsProvider(context(), control())
    const output = await provider.list({ cwd: temp })
    assert.equal(output.complete, false)
    assert.equal(output.candidates[0].name, 'storage-analyzer')
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    if (savedAgents === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = savedAgents
    await rm(temp, { recursive: true, force: true })
  }
})

test('late cancellation propagates even when no local entries are scanned', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'aus-cancel-'))
  const savedHome = process.env.DSH_HOME
  const savedAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = temp
  process.env.DSH_AGENTS_HOME = join(temp, 'agents')
  t.after(async () => {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    if (savedAgents === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = savedAgents
    await rm(temp, { recursive: true, force: true })
  })
  const controller = new AbortController()
  const reason = new Error('cancelled after packaged discovery')
  t.mock.method(FileSystemSkillProvider.prototype, 'list', async () => {
    controller.abort(reason)
    return []
  })
  const provider = new AgentUsefulSkillsProvider(context(), control())
  await assert.rejects(provider.list({ signal: controller.signal }), (error) => error === reason)
})

test('pre-aborted discovery rejects with the real installed provider', async () => {
  const controller = new AbortController()
  const reason = new Error('already cancelled')
  controller.abort(reason)
  const provider = new AgentUsefulSkillsProvider(context(), control())
  await assert.rejects(provider.list({ signal: controller.signal }), (error) => error === reason)
})

test('host packages are optional peers with a reproducible development version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const key = '@deepseek-ai/dsh-skill-filesystem'
  assert.equal(pkg.dependencies?.[key], undefined)
  assert.equal(pkg.peerDependenciesMeta?.[key]?.optional, true)
  assert.equal(pkg.peerDependencies[key], pkg.engines.dsh)
  assert.equal(pkg.devDependencies[key], '0.2.2-rc.1')
})

test('unexpected manual-only candidates are not registered', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'aus-manual-contract-'))
  const savedHome = process.env.DSH_HOME
  const savedAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = temp
  process.env.DSH_AGENTS_HOME = join(temp, 'agents')
  try {
    t.mock.method(FileSystemSkillProvider.prototype, 'list', async () => [
      { name: 'using-superpowers', invocation: { modelInvocable: false, userInvocable: true } },
      { name: 'unexpected-manual', invocation: { modelInvocable: false, userInvocable: true } },
    ])
    const out = await new AgentUsefulSkillsProvider(context(), control()).list({ cwd: temp })
    assert.deepEqual(out.candidates.map((item) => item.name), ['using-superpowers'])
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    if (savedAgents === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = savedAgents
    await rm(temp, { recursive: true, force: true })
  }
})

test('inaccessible skill metadata keeps discovery incomplete; missing metadata does not', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'aus-stat-contract-'))
  const savedHome = process.env.DSH_HOME
  const savedAgents = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = temp
  process.env.DSH_AGENTS_HOME = join(temp, 'agents')
  const directory = join(temp, 'skills', 'storage-analyzer')
  const path = join(directory, 'SKILL.md')
  try {
    await mkdir(directory, { recursive: true })
    const provider = new AgentUsefulSkillsProvider(context(), control())
    t.mock.method(FileSystemSkillProvider.prototype, 'list', async () => [{ name: 'storage-analyzer' }])
    assert.equal((await provider.list({ cwd: temp })).complete, true)
    const originalStat = fsPromises.stat
    const mock = t.mock.method(fsPromises, 'stat', async (target, ...args) => {
      if (target === path) throw Object.assign(new Error('temporarily inaccessible'), { code: 'EACCES' })
      return originalStat(target, ...args)
    })
    syncBuiltinESMExports()
    try {
      const output = await provider.list({ cwd: temp })
      assert.equal(output.complete, false)
      assert.equal(output.candidates[0].name, 'storage-analyzer')
    } finally {
      mock.mock.restore()
      syncBuiltinESMExports()
    }
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    if (savedAgents === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = savedAgents
    await rm(temp, { recursive: true, force: true })
  }
})
