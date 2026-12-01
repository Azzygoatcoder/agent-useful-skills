import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Run through npm/pnpm so the same package manager packs and consumes the artifact.
const manager = process.env.npm_execpath
assert.ok(manager, 'Run npm run test:pack (or pnpm run test:pack)')
const pnpm = basename(manager).includes('pnpm')
const managerCommand = manager.endsWith('.exe') ? manager : process.execPath
const managerArgs = manager.endsWith('.exe') ? [] : [manager]
const root = fileURLToPath(new URL('..', import.meta.url))
const providerRoot = dirname(dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-skill-filesystem'))))
const provider = JSON.parse(await readFile(join(providerRoot, 'package.json'), 'utf8'))
const temp = await mkdtemp(join(tmpdir(), 'aus-package-'))

function run(executable, args, cwd, env = process.env) {
  const result = spawnSync(executable, args, { cwd, env, encoding: 'utf8', timeout: 120000, windowsHide: true })
  assert.equal(result.status, 0, [result.error?.message, result.stdout, result.stderr].filter(Boolean).join('\n'))
  return result.stdout
}

try {
  run(managerCommand, [...managerArgs, 'pack', '--pack-destination', temp, '--json', ...(pnpm ? [] : ['--ignore-scripts'])], root)
  const archives = (await readdir(temp)).filter((file) => file.endsWith('.tgz'))
  assert.equal(archives.length, 1)
  const consumer = join(temp, 'consumer')
  await mkdir(consumer)
  await writeFile(join(consumer, 'package.json'), JSON.stringify({
    private: true,
    dependencies: {
      'agent-useful-skills': 'file:' + join(temp, archives[0]).replaceAll('\\', '/'),
      '@deepseek-ai/dsh-skill-filesystem': provider.version,
    },
  }))
  // Install only the artifact and a host-supplied provider. Repository dev files
  // and archive/ cannot accidentally make the packaged self-check pass.
  run(managerCommand, [...managerArgs, 'install', '--ignore-scripts', '--prefer-offline', ...(pnpm ? [] : ['--no-audit', '--no-fund'])], consumer)
  const installed = join(consumer, 'node_modules', 'agent-useful-skills')
  assert.equal(existsSync(join(installed, 'archive')), false)
  assert.equal(existsSync(join(installed, 'tests')), false)
  const home = join(temp, 'home')
  await mkdir(home)
  const output = run(process.execPath, [join(installed, 'bin', 'verify-plugin.mjs')], consumer, {
    ...process.env, DSH_HOME: home, DSH_AGENTS_HOME: join(temp, 'agents'),
  })
  assert.match(output, /13\/13/)
  assert.match(output, /using-superpowers.*get\(\)/)
  assert.match(output, /全部通过/)
  console.log('Packed consumer verified with host provider ' + provider.version + ': 13 model skills + 1 manual-only skill; archive/tests absent.')
} finally {
  await rm(temp, { recursive: true, force: true })
}
