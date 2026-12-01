// agent-useful-skills — DSH bundle entry.
//
// Registers the DEFAULT skill collection from skills.manifest.json
// (the same set bin/redeploy-skills.ps1 deploys). Skills kept in the repo
// but absent from the manifest remain available as archived/optional files;
// they are not advertised by the bundle.
//
// Coexistence / idempotency contract:
//  1. The provider SKIPS every skill name already present in the standard
//     skill roots (user ~/.dsh/skills, ~/.agents/skills, and the cwd project's
//     .dsh/skills / .agents/skills) — so a machine that already deployed these
//     skills via junctions keeps its copies and nothing duplicates.
//  2. Remaining candidates carry rank 700, BELOW every standard root rank
//     (project 100/200, runtime 250, custom 300, user 400/500, bundled 600),
//     so another registration of the same name in that layer wins by priority.
//     The plugin's copies only surface where nothing else provides the name.
//  3. apply() is idempotent within one context; independent contexts register
//     independently, and disposal permits a clean remount.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { access, readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem'

export const name = 'agent-useful-skills'
export const inject = ['skills']

const PACKAGE_ROOT = fileURLToPath(new URL('.', import.meta.url))
/** Below every standard root rank — the plugin copy only wins when nothing else provides the skill. */
export const FALLBACK_RANK = 700
export const PROVIDER_SOURCE = 'plugin:agent-useful-skills'
const MANUAL_SKILL_NAMES = new Set(['using-superpowers'])

/** Default skills the bundle registers. Everything else remains in the repo as archived/optional. */
export const DEFAULT_SKILL_NAMES = JSON.parse(
  readFileSync(join(PACKAGE_ROOT, 'skills.manifest.json'), 'utf8'),
).default

/** Skill base roots inside the installed package: `skills/` plus every plugin's nested `skills/` folder. */
export function repoSkillBases(packageRoot = PACKAGE_ROOT) {
  const bases = []
  const top = join(packageRoot, 'skills')
  if (existsSync(top)) bases.push(top)
  const plugins = join(packageRoot, 'plugins')
  if (existsSync(plugins)) {
    for (const sub of readdirSync(plugins, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue
      const nested = join(plugins, sub.name, 'skills')
      if (existsSync(nested)) bases.push(nested)
    }
  }
  return bases
}

/** Every single-level skill directory underneath the bases (the redeploy-skills.ps1 contract). */
export function repoSkillRoots(packageRoot = PACKAGE_ROOT) {
  const dirs = []
  for (const base of repoSkillBases(packageRoot)) {
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(join(base, entry.name))
    }
  }
  return dirs
}

/** Archived/optional skill directories kept in the repository but not in default skill roots. */
export const ARCHIVE_ROOT = join(PACKAGE_ROOT, 'archive')
export function archivedSkillRoots(packageRoot = PACKAGE_ROOT) {
  const dir = join(packageRoot, 'archive')
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name))
}

/** Nearest ancestor containing .git (same shape as the host provider's project-root discovery). */
export async function findProjectRoot(cwd) {
  let current = cwd
  for (;;) {
    try {
      await access(join(current, '.git'))
      return current
    } catch { /* keep walking */ }
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

async function collectNames(root, found, parser, signal) {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  for (const entry of entries) {
    if (entry.name === '.system') continue
    const full = join(root, entry.name)
    try {
      const info = await stat(full)
      const path = info.isDirectory() ? join(full, 'SKILL.md') : entry.name.endsWith('.md') ? full : undefined
      if (path === undefined) continue
      // Unlike existsSync, stat distinguishes a missing file from an
      // inaccessible one. The latter must invalidate the discovery result.
      if (!(await stat(path)).isFile()) continue
      // Directory names are not skill identities: malformed frontmatter is
      // ignored by DSH, and a valid file may declare a different name.
      const definition = await parser.get({ locator: { path }, provider: name, source: 'custom' }, { signal })
      if (definition !== undefined) found.add(definition.name)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    signal?.throwIfAborted()
  }
}

/**
 * Skill names already provided by the standard filesystem roots. These are
 * the names this plugin must NOT re-register (dedup against junction
 * deployments and any other local copy).
 */
async function observeExistingSkills(cwd, ctx = { logger: console, get: () => undefined }, signal) {
  signal?.throwIfAborted()
  const found = new Set()
  const roots = [
    join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'skills'),
    join(process.env.DSH_AGENTS_HOME ?? join(homedir(), '.agents'), 'skills'),
  ]
  if (cwd !== undefined) {
    const project = await findProjectRoot(cwd)
    if (project !== null) {
      roots.push(join(project, '.dsh', 'skills'), join(project, '.agents', 'skills'))
    }
  }
  const lifecycle = new AbortController()
  const parser = new FileSystemSkillProvider(ctx, { signal: lifecycle.signal, invalidate() {} }, {
    includeDefaultRoots: false, watch: false,
  })
  try {
    let complete = true
    for (const root of roots) {
      signal?.throwIfAborted()
      try {
        await collectNames(root, found, parser, signal)
      } catch (error) {
        signal?.throwIfAborted()
        ctx.logger.warn(`agent-useful-skills local skill discovery failed: ${String(error)}`)
        complete = false
      }
    }
    signal?.throwIfAborted()
    return { names: found, complete }
  } finally {
    lifecycle.abort()
  }
}

export async function existingSkillNames(cwd, ctx, signal) {
  return (await observeExistingSkills(cwd, ctx, signal)).names
}

/**
 * The host provider (rank 300 for custom dirs) would SHADOW user-root skills
 * (rank 400). We subclass: discovery/parsing stays official; list() first
 * drops names already present in standard roots, then demotes the survivors
 * to a fallback rank so any other same-name registration wins by priority.
 */
export class AgentUsefulSkillsProvider extends FileSystemSkillProvider {
  constructor(ctx, control) {
    super(ctx, control, {
      providerName: name,
      includeDefaultRoots: false,
      watch: false,
      customSkillDirs: repoSkillBases(),
    })
  }

  async list(options) {
    options.signal?.throwIfAborted()
    let output
    try {
      output = await super.list(options)
    } catch (error) {
      if (options.signal?.aborted) throw error
      this.ctx.logger.warn(`agent-useful-skills provider list failed: ${String(error)}`)
      return { candidates: [], complete: false }
    }
    options.signal?.throwIfAborted()
    const candidates = Array.isArray(output) ? output : output.candidates
    const complete = Array.isArray(output) ? true : output.complete
    const existing = await observeExistingSkills(options.cwd, this.ctx, options.signal)
    const visible = candidates
      // Only explicitly supported manual-only skills remain user-loadable;
      // the host applies invocation policy.
      .filter((candidate) => DEFAULT_SKILL_NAMES.includes(candidate.name) || (MANUAL_SKILL_NAMES.has(candidate.name) && candidate.invocation.modelInvocable === false))
      .filter((candidate) => !existing.names.has(candidate.name))
      .map((candidate) => ({
        ...candidate,
        rank: FALLBACK_RANK,
        provider: name,
        source: PROVIDER_SOURCE,
      }))
    options.signal?.throwIfAborted()
    return { candidates: visible, complete: complete && existing.complete }
  }
}

const mountedContexts = new WeakSet()

export function apply(ctx) {
  if (mountedContexts.has(ctx)) return
  // registerProvider owns provider teardown. Only mark a successful mount;
  // registry errors must reach the host rather than masquerade as duplicates.
  ctx.skills.registerProvider((control) => new AgentUsefulSkillsProvider(ctx, control))
  mountedContexts.add(ctx)
  ctx.effect(() => () => {
    mountedContexts.delete(ctx)
  })
}