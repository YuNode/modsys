#!/usr/bin/env node
/**
 * 发布 packages/modsys 到 npm（npmjs.com）。
 *
 * 认证方式：读取仓库根目录 `.env` 中的 NPM_TOKEN；发布期间临时生成项目级 .npmrc
 * （内容为 `//registry.npmjs.org/:_authToken=${NPM_TOKEN}`，由 npm 展开，token 不落盘），
 * 结束后自动删除并恢复原有配置。不要用 NODE_AUTH_TOKEN 环境变量——npm CLI 不消费它。
 *
 * 用法（经根 package.json 调用）：
 *   npm run publish                      # 构建后发布
 *   npm run publish -- --dry-run         # 只打包预览，不真正发布
 *   npm run publish -- --tag next        # 发布为 next dist-tag
 *   npm run publish -- --access public   # 若包名带 scope，需显式声明公开
 */

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 解析 .env：支持 # 注释、KEY=VALUE、值两侧成对引号；缺失返回空对象 */
function loadEnv(envPath) {
  let raw
  try {
    raw = readFileSync(envPath, 'utf8')
  } catch {
    return {}
  }
  const env = {}
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim()
    if (!text || text.startsWith('#')) continue
    const eq = text.indexOf('=')
    if (eq === -1) continue
    const key = text.slice(0, eq).trim()
    let value = text.slice(eq + 1).trim()
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1)
    }
    env[key] = value
  }
  return env
}

const env = loadEnv(resolve(root, '.env'))
const token = env.NPM_TOKEN
if (!token) {
  console.error('[publish] 缺少 NPM_TOKEN：请在仓库根 .env 中配置 NPM_TOKEN=<npm token>')
  process.exit(1)
}

const pkg = JSON.parse(readFileSync(resolve(root, 'packages/modsys/package.json'), 'utf8'))

// 临时项目级 .npmrc：token 以 ${NPM_TOKEN} 引用，不写入明文
const npmrcPath = resolve(root, '.npmrc')
const npmrcBackup = `${npmrcPath}.publish-bak`
const hadNpmrc = existsSync(npmrcPath)
const restoreNpmrc = () => {
  try {
    if (hadNpmrc) renameSync(npmrcBackup, npmrcPath)
    else rmSync(npmrcPath, { force: true })
  } catch {
    // 忽略恢复失败，避免掩盖主流程错误
  }
}
if (hadNpmrc) renameSync(npmrcPath, npmrcBackup)
writeFileSync(npmrcPath, '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n')
process.on('exit', restoreNpmrc)

function npm(args) {
  return spawnSync('npm', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, NPM_TOKEN: token },
  })
}

// ① 校验 token：先确认身份有效，避免发布阶段才收到难懂的 404/401
const who = npm(['whoami'])
if (who.status !== 0) {
  console.error('[publish] NPM_TOKEN 校验失败（npm whoami 未通过）：')
  console.error((who.stderr || '').trim())
  console.error(
    '请在 https://www.npmjs.com/settings/<用户名>/tokens 重新生成 token（账号开 2FA 时须用 Automation 或可绕过 2FA 的 Granular token）后更新 .env。',
  )
  process.exit(1)
}
const username = (who.stdout || '').trim()

// ② 校验包名可用性：已存在且自己不是 owner 时直接失败并给出改名建议
const view = npm(['view', pkg.name, 'maintainers', '--json'])
if (view.status === 0) {
  let owners = []
  try {
    const parsed = JSON.parse(view.stdout)
    owners = Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    owners = []
  }
  // maintainers 元素可能是 "name <email>" 字符串或 { name, email } 对象，统一取用户名
  const ownerNames = owners
    .map((o) => {
      if (typeof o === 'string') return o.trim().split(/[\s<]/)[0]
      return o?.name
    })
    .filter(Boolean)
  if (!ownerNames.includes(username)) {
    console.error(
      `[publish] 包名 "${pkg.name}" 已被占用（所有者：${owners.join(', ') || '未知'}），当前用户 ${username} 无发布权限。`,
    )
    console.error('请修改 packages/modsys/package.json 的 name（如 @<你的 scope>/modsys 或其他未占用名称）后重试。')
    process.exit(1)
  }
}

// ③ 发布前先构建，保证 dist 与当前源码一致
const build = spawnSync('npm', ['run', 'build', '--workspace', 'modsys'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, NPM_TOKEN: token },
})
if (build.status !== 0) {
  process.exit(build.status ?? 1)
}

// ④ 发布；额外参数（--dry-run / --tag / --access）透传（继承输出，便于看到 npm 明细与报错）
const extraArgs = process.argv.slice(2)
const result = spawnSync('npm', ['publish', '--workspace', 'modsys', ...extraArgs], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, NPM_TOKEN: token },
})
process.exit(result.status ?? 1)
