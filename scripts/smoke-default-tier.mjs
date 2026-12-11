#!/usr/bin/env node
/**
 * 冒烟：每模式档位（cfg.defaultTier）读取与回落。
 *
 * 覆盖
 *   defaultTierOf — 合法值原样返回；未配置 / 非法档位 / 未知能力 → 空串（让上层继续回落）
 *   runRender 优先级 — 通过源码断言：perModeTier 在画布 settings 之前生效
 *
 * 用法：node scripts/smoke-default-tier.mjs
 */
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'svs-default-tier-'))
let passed = 0
const ok = (cond, name) => {
  assert.ok(cond, name)
  passed += 1
  console.log('  ok -', name)
}

try {
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    defaultTier: {
      'video.text2video': 'fast',
      'image.text2image': 'quality',
      'video.image2video': 'balanced',
      'video.reference2video': 'ultra',
    },
  }), 'utf8')
  process.env.DSH_SVS_CONFIG = join(dir, 'config.json')

  const { _internals } = await import('../lib/index.js')
  const { defaultTierOf } = _internals

  console.log('# defaultTierOf')
  ok(defaultTierOf('video.text2video') === 'fast', '合法值原样返回')
  ok(defaultTierOf('image.text2image') === 'quality', '图片能力的档位也能读')
  ok(defaultTierOf('video.reference2video') === '', '非法档位（ultra）回落为空串')
  ok(defaultTierOf('audio.music') === '', '未配置的能力返回空串')
  ok(defaultTierOf('') === '', '空能力名返回空串')
  ok(defaultTierOf(undefined) === '', 'undefined 能力名不抛错')

  writeFileSync(join(dir, 'config.json'), JSON.stringify({}), 'utf8')
  ok(defaultTierOf('video.text2video') === '', '配置里没有 defaultTier 段时返回空串')

  console.log('# runRender 优先级（源码断言）')
  const src = readFileSync(join(ROOT, 'lib', 'index.js'), 'utf8')
  const i = src.indexOf('const perModeTier = defaultTierOf(cap)')
  ok(i > 0, 'runRender 里读取了模式档位')
  const block = src.slice(i, i + 700)
  ok(/if \(perModeTier\) \{\s*\n\s*opts = \{ \.\.\.opts, tier: perModeTier \}/.test(block),
    '有模式档位时直接采用它')
  ok(block.indexOf('else if (settings.configured === true)') > block.indexOf('perModeTier'),
    '画布档位只作为 else 分支（模式档位优先）')

  console.log(`\npassed ${passed} checks`)
  console.log('default-tier smoke passed')
} finally {
  delete process.env.DSH_SVS_CONFIG
  rmSync(dir, { recursive: true, force: true })
}
