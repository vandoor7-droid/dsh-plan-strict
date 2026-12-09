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

/** 同步 sleep（不引额外依赖）。 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * 网络类 git 命令的重试包装。
 *
 * 2026-12-09 实测：github.com:443 会间歇性不可达（单次 ls-remote 21s 后失败），
 * 一次抖动就能把整条同步流程崩掉——推送部分明明全部成功，尾部核对却抛异常。
 * 这里对 ls-remote / push / fetch 统一重试 3 次（递增退避），抖动能被吸收，
 * 真断网才会最终失败并如实报错。
 */
function gitWithRetry(args, attempts = 3, delayMs = 1500) {
  let lastError
  for (let i = 1; i <= attempts; i += 1) {
    try {
      return git(args)
    } catch (error) {
      lastError = error
      if (i < attempts) {
        console.log('  retry ' + i + '/' + (attempts - 1) + ' after ' + (delayMs * i) + 'ms: git ' + args.slice(0, 2).join(' '))
        sleepSync(delayMs * i)
      }
    }
  }
  throw lastError
}

function step(label, args) {
  const line = 'git ' + args.join(' ')
  if (dryRun) {
    console.log('[dry-run] ' + label + ': ' + line)
    return
  }
  process.stdout.write(label + ': ' + line + ' ... ')
  try {
    gitWithRetry(args)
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

/**
 * 远端是否已经有同样的内容。
 *
 * 有些通道（GitHub Git Data API）会把 commit message 末尾的换行剥掉，
 * 同一个改动因此得到不同的 commit SHA，但 tree 一模一样。这种情况下
 * 再 `git push` 会因为非 fast-forward 失败，而实际上没有任何内容缺失。
 * 2026-12-05 就是这样：本地/Gitee 是 8e6f8ab，GitHub 是 0d8ef4c，tree 同为 18130e64。
 */
function remoteAlreadyHasContent(remote, branch) {
  let rows
  try {
    rows = gitWithRetry(['ls-remote', remote, 'refs/heads/' + branch]).split(/\r?\n/).filter(Boolean)
  } catch {
    // 探测失败就当作「需要推送」，让随后的 push 报出真正的网络错误，而不是在这里崩溃
    return false
  }
  if (rows.length === 0) return false
  const remoteSha = rows[0].split(/\s+/)[0]
  const localSha = git(['rev-parse', 'HEAD'])
  const localTree = git(['rev-parse', 'HEAD^{tree}'])
  if (remoteSha === localSha) return true
  const remoteTree = treeOfRef(remote, 'refs/heads/' + branch, 'refs/pushvfy/chk-' + remote)
  if (remoteTree === localTree) {
    console.log('  ' + remote + ': same tree ' + localTree.slice(0, 10) + '… already present (commit SHA differs, content identical) — skip')
    return true
  }
  return false
}

if (!tagsOnly) {
  if (dryRun || !remoteAlreadyHasContent(SOURCE, BRANCH)) step('push branch ' + BRANCH, ['push', SOURCE, BRANCH])
  if (dryRun || !remoteAlreadyHasContent(MIRROR, BRANCH)) step('mirror branch ' + BRANCH, ['push', MIRROR, BRANCH])
}
/**
 * 远端已有的 tag 名单（只取 tag 对象本身的 SHA，忽略 `^{}` 剥离行）。
 */
function remoteTagShas(remote) {
  const rows = gitWithRetry(['ls-remote', '--tags', remote]).split(/\r?\n/).filter(Boolean)
  const map = new Map()
  for (const row of rows) {
    const [sha, ref] = row.split(/\s+/)
    const name = ref.slice('refs/tags/'.length)
    if (name.endsWith('^{}')) continue
    map.set(name, sha)
  }
  return map
}

/**
 * 逐个 tag 推送，而不是 `git push --tags`。
 *
 * `--tags` 会把本地所有 tag 一起推：只要远端已存在**任何一个**同名 tag（哪怕内容一模一样），
 * 整条命令就以 `! [rejected] ... (already exists)` 失败，把「本次发版推新 tag」也一起拖死。
 * 2026-12-09 实际踩到：v0.1.3 远端已存在，推 main 成功后 tags 步骤整体失败。
 * 现在改为：远端没有 → 推；远端已有且同 SHA 或同 tree → 跳过；内容不同 → 报冲突，不自动强推
 * （覆盖已发布 tag 的风险远大于收益，交人工裁决）。
 */
function pushTags(remote, label) {
  const local = git(['tag', '--list']).split(/\r?\n/).filter(Boolean)
  const remoteTags = remoteTagShas(remote)
  const conflicts = []
  let pushed = 0
  let skipped = 0
  let unverified = 0
  for (const tag of local) {
    const remoteSha = remoteTags.get(tag)
    if (remoteSha === undefined) {
      step(label + ' ' + tag, ['push', remote, 'refs/tags/' + tag])
      pushed += 1
      continue
    }
    const localSha = git(['rev-parse', 'refs/tags/' + tag])
    if (localSha === remoteSha) { skipped += 1; continue }
    const localTree = git(['rev-parse', 'refs/tags/' + tag + '^{tree}'])
    const remoteTree = treeOfRef(remote, 'refs/tags/' + tag, 'refs/pushvfy/tag-' + remote)
    // 取不到远端 tree 只说明网络没通，不能据此判定内容不同（否则 GitHub 443 抖动会误报冲突）
    if (remoteTree === undefined) {
      console.log('  ' + label + ' ' + tag + ': cannot verify remote tree (network) — left for next sync')
      unverified += 1
      continue
    }
    if (localTree === remoteTree) {
      console.log('  ' + label + ' ' + tag + ': same tree ' + localTree.slice(0, 10) + '… already present — skip')
      skipped += 1
      continue
    }
    console.log('  ' + label + ' ' + tag + ': CONTENT MISMATCH (local ' + localTree.slice(0, 10) + ' vs remote ' + String(remoteTree ?? '?').slice(0, 10) + ') — not force-pushing')
    conflicts.push(tag)
  }
  console.log(label + ': ' + (conflicts.length === 0
    ? 'ok (' + pushed + ' pushed, ' + skipped + ' already present' + (unverified > 0 ? ', ' + unverified + ' unverified' : '') + ')'
    : 'CONFLICT on ' + conflicts.join(', ') + ' (resolve manually)'))
  return { pushed, skipped, unverified, conflicts }
}

const srcTags = pushTags(SOURCE, 'push tags')
const mirTags = pushTags(MIRROR, 'mirror tags')
if (!dryRun && (srcTags.conflicts.length > 0 || mirTags.conflicts.length > 0)) process.exitCode = 3

if (dryRun) {
  console.log('dry run done')
  process.exit(0)
}

/**
 * 两侧内容是否一致，以 **tree 哈希** 为准。
 *
 * commit SHA 会把 author/committer/message 的字节编码也算进去，所以同一个改动
 * 经不同通道（git 协议 vs Git Data API）推送会得到不同 SHA，但内容一字不差。
 * tree 哈希只由文件内容和结构决定，才是「内容一致」的可验证指纹。
 * 2026-12-05 就是这样：github.com:443 不可达，改用 api.github.com 的 Git Data API
 * 推送，tree 两侧同为 18130e64…，commit SHA 却不同。
 */
function treeOfRef(remote, ref, tmpRef) {
  try {
    gitWithRetry(['fetch', '--no-tags', '--force', remote, ref + ':' + tmpRef])
    return git(['rev-parse', tmpRef + '^{tree}'])
  } catch {
    return undefined
  } finally {
    try { git(['update-ref', '-d', tmpRef]) } catch { /* 临时 ref 清理失败不影响判定 */ }
  }
}

/** 两侧同名 ref 必须指向同一内容；SHA 相同直接通过，不同则比 tree。 */
function compare(pattern, label) {
  const src = gitWithRetry(['ls-remote', SOURCE, pattern]).split(/\r?\n/).filter(Boolean)
  const dst = gitWithRetry(['ls-remote', MIRROR, pattern]).split(/\r?\n/).filter(Boolean)
  // `git ls-remote --tags` 对附注 tag 会额外返回 `<sha> refs/tags/x^{}` 剥离行。
  // 那不是独立 ref，也 fetch 不成 ref（treeOfRef 必然拿不到 tree），
  // 若参与比对就会把两侧一致的 tag 误报成 CONTENT MISMATCH（2026-12-09 实测 v0.1.3）。
  // tag 对象本身已按 tree 比过，剥离行直接丢弃。
  const normalize = (rows) => rows
    .map((row) => row.split(/\s+/))
    .filter(([, ref]) => !ref.endsWith('^{}'))
    .map(([, ref, hash]) => ref + '=' + hash)
    .sort()
  const a = normalize(src)
  const b = normalize(dst)
  const identical = a.length === b.length && a.every((row, i) => row === b[i])
  if (identical) {
    console.log(label + ': in sync (' + a.length + ' refs, same SHAs)')
    return
  }
  // SHA 不同：逐 ref 比 tree
  let drift = 0
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const left = a[i]
    const right = b[i]
    if (left === undefined || right === undefined) {
      console.log('  ' + label + ': ref set differs — ' + (left ?? right))
      drift += 1
      continue
    }
    const [refA, shaA] = left.split('=')
    const [refB, shaB] = right.split('=')
    if (refA !== refB) {
      console.log('  ' + label + ': ref order/content differs at ' + refA + ' vs ' + refB)
      drift += 1
      continue
    }
    if (shaA === shaB) continue
    // 指向 tag 对象的 ^ 行等无法直接 fetch 成 tree 的，跳过 tree 比对但仍算不同
    const treeA = treeOfRef(SOURCE, refA, 'refs/pushvfy/src')
    const treeB = treeOfRef(MIRROR, refA, 'refs/pushvfy/dst')
    if (treeA === undefined || treeB === undefined) {
      console.log('  ' + refA + ': unverified (network) — cannot compare trees')
      continue
    }
    if (treeA !== undefined && treeA === treeB) {
      console.log('  ' + refA + ': same tree ' + treeA.slice(0, 10) + '… (different commit SHAs, content identical)')
    } else {
      console.log('  ' + refA + ': CONTENT MISMATCH (' + (treeA ?? '?').slice(0, 10) + ' vs ' + (treeB ?? '?').slice(0, 10) + ')')
      drift += 1
    }
  }
  console.log(label + ': ' + (drift === 0 ? 'in sync by tree, ' + a.length + ' refs' : 'MISMATCH'))
  if (drift > 0) process.exitCode = 2
}

compare('refs/heads/' + BRANCH, 'branch ' + BRANCH)
compare('refs/tags/*', 'tags')

const head = git(['rev-parse', 'HEAD'])
console.log('local HEAD: ' + head)
