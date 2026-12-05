#!/usr/bin/env node
// 双远端同步：origin (GitHub) 是源头，gitee 是只读镜像。
// 用法：
//   node scripts/push-both.mjs              推 main + 所有 tag，并核对两侧 refs
//   node scripts/push-both.mjs --tags-only  只推 tag
//   node scripts/push-both.mjs --dry-run    只打印将要执行的命令
// 任一侧失败或两侧 refs 不一致 -> 非零退出。
import { execFileSync } from 'node:child_process'
import process from 'node:process'

const SOURCE = 'origin'
const MIRROR = 'gitee'
const BRANCH = 'main'

const argv = new Set(process.argv.slice(2))
const dryRun = argv.has('--dry-run')
const tagsOnly = argv.has('--tags-only')

/** @param {string[]} args */
function git(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim()
}

function step(label, args) {
  const line = 'git ' + args.join(' ')
  if (dryRun) {
    console.log('[dry-run] ' + label + ': ' + line)
    return
  }
  process.stdout.write(label + ': ' + line + ' ... ')
  try {
    git(args)
    console.log('ok')
  } catch (error) {
    console.log('FAILED')
    const detail = error && error.stderr ? String(error.stderr).trim() : String(error)
    console.error(detail)
    process.exit(1)
  }
}

const remotes = git(['remote']).split(/\r?\n/).filter(Boolean)
for (const name of [SOURCE, MIRROR]) {
  if (!remotes.includes(name)) {
    console.error('missing remote "' + name + '"; run: git remote add ' + name + ' <url>')
    process.exit(1)
  }
}

if (!tagsOnly) {
  step('push branch ' + BRANCH, ['push', SOURCE, BRANCH])
  step('mirror branch ' + BRANCH, ['push', MIRROR, BRANCH])
}
step('push tags', ['push', SOURCE, '--tags'])
step('mirror tags', ['push', MIRROR, '--tags'])

if (dryRun) {
  console.log('dry run done')
  process.exit(0)
}

/** 两侧同名 ref 必须指向同一对象。 */
function compare(pattern, label) {
  const src = git(['ls-remote', SOURCE, pattern]).split(/\r?\n/).filter(Boolean)
  const dst = git(['ls-remote', MIRROR, pattern]).split(/\r?\n/).filter(Boolean)
  const normalize = (rows) => rows
    .map((row) => row.split(/\s+/))
    .map(([hash, ref]) => ref + '=' + hash)
    .sort()
  const a = normalize(src)
  const b = normalize(dst)
  const same = a.length === b.length && a.every((row, i) => row === b[i])
  console.log(label + ': ' + (same ? 'in sync (' + a.length + ' refs)' : 'MISMATCH'))
  if (!same) {
    console.log('  ' + SOURCE + ': ' + (a.join(', ') || '(none)'))
    console.log('  ' + MIRROR + ': ' + (b.join(', ') || '(none)'))
    process.exitCode = 2
  }
}

compare('refs/heads/' + BRANCH, 'branch ' + BRANCH)
compare('refs/tags/*', 'tags')

const head = git(['rev-parse', 'HEAD'])
console.log('local HEAD: ' + head)
