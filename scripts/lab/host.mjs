import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const guard = join(here, 'loopback.cjs')
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'))
export const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const purgeDigests = new Map([
  ['b93f5ae8f121670fb0b413dda09224ad44ba28f21d53e3178d2cc8e3d05c21be', '1.9.3'],
  ['fbddd73755459af8c30e949814b492cb1afe95151c7a8803b2b7f1d5f262c2c2', '1.8.15'],
])

export async function until(read, label, timeout = 15_000) {
  const end = Date.now() + timeout
  do {
    const value = await read()
    if (value) return value
    await delay(100)
  } while (Date.now() < end)
  throw new Error('Timeout waiting for ' + label)
}

function environment(root, home, aiBase) {
  const env = {}
  for (const key of ['PATH', 'SystemRoot', 'PATHEXT', 'ComSpec', 'WINDIR', 'LANG', 'LC_ALL', 'PROCESSOR_ARCHITECTURE']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  const user = join(root, 'user')
  const local = join(user, 'local')
  const temp = join(root, 'tmp')
  for (const dir of [user, local, temp, join(user, 'config')]) fs.mkdirSync(dir, { recursive: true })
  return {
    ...env, HOME: user, USERPROFILE: user, APPDATA: join(user, 'config'), LOCALAPPDATA: local,
    TMP: temp, TEMP: temp, TMPDIR: temp, XDG_CONFIG_HOME: join(user, 'config'), XDG_CACHE_HOME: local,
    DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DSH_TELEMETRY_MODE: 'off',
    PLAN_STRICT_AIBASE: aiBase, PURGE_DSH_CLI: join(aiBase, 'dsh/lib/bin.js'),
    PLAN_LAB_FAKE: 'not-a-credential', NO_COLOR: '1',
  }
}

function extract(tgz, dest) {
  fs.mkdirSync(dest, { recursive: true })
  execFileSync('tar', ['-xzf', resolve(tgz), '-C', dest, '--strip-components', '1'], { windowsHide: true })
}

export function prepare({ host, plugin, purge, gateway }) {
  const root = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'plan-strict-lab-')))
  const home = join(root, 'home')
  const profile = join(home, 'profiles', 'ps')
  const cwd = join(root, 'workspace')
  const aiBase = join(home, 'cli', 'node_modules', '@deepseek-ai')
  const source = resolve(host, 'node_modules')
  const version = json(join(source, '@deepseek-ai/dsh/package.json')).version
  const purgeVersion = purgeDigests.get(sha(purge))
  assert.ok(purgeVersion, 'unverified Purge tarball')
  assert.match(gateway, /^http:\/\/127\.0\.0\.1:\d+$/)
  fs.writeFileSync(join(root, '.plan-strict-lab'), home)
  fs.mkdirSync(profile, { recursive: true })
  fs.mkdirSync(cwd)
  fs.writeFileSync(join(cwd, 'marker.txt'), 'Plan Strict test marker\n')
  fs.cpSync(source, dirname(aiBase), { recursive: true, filter: file => !fs.lstatSync(file).isSymbolicLink() })
  const plugins = join(profile, 'node_modules')
  const plan = join(plugins, 'dsh-plan-strict')
  const community = join(plugins, 'dsh-purge-community')
  extract(plugin, plan)
  extract(purge, community)
  // The real Purge npm artifact declares yaml 2.9.1, not bundled in its tgz.
  // Reuse the host dependency only when the exact version matches.
  const yaml = join(source, 'yaml')
  if (fs.existsSync(join(yaml, 'package.json'))) {
    assert.equal(json(join(yaml, 'package.json')).version, json(join(community, 'package.json')).dependencies.yaml)
    fs.cpSync(yaml, join(community, 'node_modules', 'yaml'), { recursive: true, dereference: true })
  }
  assert.equal(json(join(community, 'package.json')).version, purgeVersion)
  const pkg = json(join(plan, 'package.json'))
  assert.equal(pkg.name, 'dsh-plan-strict')
  const env = environment(root, home, aiBase)
  const opts = { env, cwd, windowsHide: true, encoding: 'utf8', timeout: 60_000 }
  const cli = command => spawnSync(process.execPath, [join(plan, 'scripts/plan-strict.mjs'), command], opts)
  const apply = (identity = false) => {
    const out = execFileSync(process.execPath, ['-r', guard, join(here, 'purge.mjs'), ...identity ? ['--identity'] : []], opts)
    return JSON.parse(out.trim().split(/\r?\n/).at(-1))
  }
  const configure = (withPurge = true) => {
    const dependencies = { 'dsh-plan-strict': pkg.version }
    const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']
    if (withPurge) {
      bundles.push('dsh-purge-community')
      dependencies['dsh-purge-community'] = purgeVersion
    }
    bundles.push('dsh-plan-strict')
    fs.writeFileSync(join(profile, 'package.json'), JSON.stringify({ private: true, dsh: { profile: { bundles } }, dependencies }))
    fs.writeFileSync(join(profile, 'cordis.yml'), '[]\n')
    const overlay = [
      { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: {
        'plan-lab': { displayName: 'Local Plan Lab', api: 'openai-completions', apiKeyEnv: 'PLAN_LAB_FAKE',
          baseURL: gateway + '/v1', models: [{ id: 'lab-model', name: 'Lab model', contextWindow: 1000000,
            maxTokens: 4096, input: ['text'], reasoningEfforts: { off: 'none', low: 'low', medium: 'medium', high: 'high' } }] }
      } } },
      { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model', config: { provider: 'plan-lab', model: 'lab-model' } },
    ]
    fs.writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify(overlay, null, 2) + '\n')
  }
  configure()
  return { root, home, profile, aiBase, version, pluginVersion: pkg.version, purgeVersion, cwd, env, opts, cli, apply, configure }
}

export async function launch(lab) {
  const bin = join(lab.aiBase, 'dsh/lib/bin.js')
  const child = spawn(process.execPath, ['-r', guard, bin, '--profile', 'ps', '--host', '127.0.0.1', '--port', '0', '--no-open'],
    { cwd: lab.cwd, windowsHide: true, env: lab.env, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  const collect = b => { log = (log + b.toString()).slice(-40000) }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  const safeLog = () => log.replace(/([?&]token=)[^\s]+/gi, '$1[redacted]').replaceAll(lab.root, '<lab>')
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
      try { await exited } finally { clearTimeout(timer) }
    }
  }
  try {
    const url = await until(() => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('host exited')
      return log.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+/)?.[0]
    }, 'private host entry URL', 45000)
    const origin = new URL(url).origin
    const login = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
    const cookie = login.headers.getSetCookie().map(s => s.split(';')[0]).join('; ')
    assert.ok(cookie.length > 0, 'host sign-in did not issue cookie')
    const request = async (path, body) => {
      const response = await fetch(origin + path, {
        headers: { cookie, origin, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(20000),
      })
      const text = await response.text()
      try { return { status: response.status, json: JSON.parse(text) } }
      catch { throw new Error(path + ' returned ' + response.status + ': ' + text.slice(0, 250)) }
    }
    const status = async () => (await request('/dsh-plan-strict/status')).json
    const call = async (method, payload) => {
      const rpcId = randomUUID()
      const response = await request('/api/' + method, { type: 'client-request', rpcId, method, payload })
      const result = response.json
      assert.equal(result.type, 'server-response', method + ': ' + JSON.stringify(result).slice(0, 450))
      assert.equal(result.rpcId, rpcId)
      return result.result
    }
    const rpc = (endpoint, payload = {}) => call('plugin-rpc/plan-strict', { endpoint, payload })
    const remote = async (method, args) => {
      const result = await call(method, { args })
      assert.equal(result.ok, true, method + ' failed: ' + JSON.stringify(result).slice(0, 650))
      return result.value
    }
    return { origin, url, stop, safeLog, request, status, call, rpc, remote }
  } catch (e) {
    await stop()
    throw new Error(e.message + '\n' + safeLog().slice(-3500))
  }
}
