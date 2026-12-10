#!/usr/bin/env node
/**
 * 把服装库原图整库下载到本地缓存（默认只补缺，可重复跑）。
 *
 * 缓存目录：~/.dsh/dsh-short-video-studio/garment-cache/<real|anime>/<ID>.webp
 *   - 画布「👗 服装库」面板的缩略图优先读它（路由 /dsh-short-video-studio/api/garment/image?kind=&id=）
 *   - 「点图加入画布」也优先读它：缓存命中就完全不联网
 *   - 所以整库同步一次之后，断网也能浏览和换装
 *
 * 用法：
 *   node scripts/sync-garments.mjs              # 补缺（推荐，可中断可续跑）
 *   node scripts/sync-garments.mjs --force      # 全部重下
 *   node scripts/sync-garments.mjs --kind anime # 只同步二次元库
 *   node scripts/sync-garments.mjs --limit 20   # 只下 20 张（试网速/试通道）
 *
 * 版权：素材来自 paipiange/nvzhuang（MIT），原图按需下载；商用请自行核实素材权利。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const INDEX = join(ROOT, 'studio', 'garment-index.json')
// 与插件运行时同一位置：升级/重装不会丢
const CACHE = join(homedir(), '.dsh', 'dsh-short-video-studio', 'garment-cache')
const RAW = 'https://raw.githubusercontent.com/paipiange/nvzhuang/main'
const DIRS = { real: 'assets/img', anime: 'assets/anime/img' }

function arg(name, fallback = '') {
  const i = process.argv.indexOf('--' + name)
  if (i < 0) return fallback
  const next = process.argv[i + 1]
  return next && !next.startsWith('--') ? next : 'true'
}
const force = arg('force') === 'true'
const onlyKind = arg('kind')
const limit = Number(arg('limit', '0')) || 0
const concurrency = Math.max(1, Math.min(12, Number(arg('concurrency', '6')) || 6))

const index = JSON.parse(readFileSync(INDEX, 'utf8'))
const jobs = []
for (const gender of Object.keys(index)) {
  const group = index[gender]
  if (!group || typeof group !== 'object') continue
  for (const kind of Object.keys(DIRS)) {
    const list = Array.isArray(group[kind]) ? group[kind] : []
    if (onlyKind && kind !== onlyKind) continue
    for (const id of list) jobs.push({ kind, id })
  }
}
if (!jobs.length) {
  console.log('索引里没有可下载的条目（检查 studio/garment-index.json）')
  process.exit(0)
}
const wanted = limit ? jobs.slice(0, limit) : jobs
const target = (j) => join(CACHE, j.kind, j.id + '.webp')

let done = 0
let skipped = 0
let failed = 0
const failures = []

async function fetchOne(job) {
  const file = target(job)
  if (!force && existsSync(file) && statSync(file).size > 0) {
    skipped += 1
    return
  }
  const url = `${RAW}/${DIRS[job.kind]}/${job.id}.webp`
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'user-agent': 'dsh-svs-garment-sync' } })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      const buf = Buffer.from(await res.arrayBuffer())
      if (!buf.length) throw new Error('空响应')
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, buf)
      done += 1
      if (done % 50 === 0) console.log(`  已下载 ${done} / ${wanted.length - skipped}`)
      return
    } catch (error) {
      if (attempt === 3) {
        failed += 1
        failures.push(`${job.kind}/${job.id}: ${error.message}`)
        return
      }
      await new Promise((r) => setTimeout(r, 400 * attempt))
    }
  }
}

console.log(`服装库同步：${wanted.length} 条 → ${CACHE}${force ? '（强制重下）' : '（只补缺）'}`)
const queue = [...wanted]
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (queue.length) await fetchOne(queue.shift())
  }),
)

console.log(`\n完成：新下载 ${done} · 已有跳过 ${skipped} · 失败 ${failed}`)
if (failures.length) {
  console.log('失败样例（最多 10 条）：')
  for (const line of failures.slice(0, 10)) console.log('  -', line)
  console.log('可以直接重跑本脚本续传；外网不通时换成能访问 raw.githubusercontent.com 的网络。')
  process.exit(1)
}
console.log('缓存目录就绪：画布服装库面板与「加入画布」都会优先用本地图。')
