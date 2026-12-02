# Fork 同步指南

> 本仓库是 `fengyungithub/dsh-short-video-studio` 的 fork（`wzwei1990/dsh-short-video-studio`）。
> 我们在上游基础上叠了本地功能与修复，需要长期跟随上游升级。本文件规定版本线与同步流程，
> 目的只有一个：**同步时能一眼分清"上游的"和"我们的"**。

## 1. 版本线规则

格式：`<上游基线版本>-fork.<序号>`

| 场景 | 版本示例 |
|---|---|
| 上游 1.19.0 之上第 6 个 fork 提交 | `1.19.0-fork.6` |
| 上游发布 1.20.0 并完成同步后 | `1.20.0-fork.1` |

- **永不与上游同号**，版本号本身携带基线信息；
- semver 预发布标识合法，`github:wzwei1990/dsh-short-video-studio` 安装不受影响；
- 本地功能越多、序号越大，但基线变了就重置为 `-fork.1`。

## 2. 同步流程

```bash
git fetch upstream
git merge upstream/main          # 只 merge，绝不 rebase
```

**禁止 rebase / force-push**：仓库已被安装端按 commit 锁定，改写已推送历史会让锁文件与本地副本错乱。

同步后：

```bash
node --check lib/index.js && node --check lib/client.js && node --check studio/app.js
npm run smoke
```

## 3. 冲突处理口径（固定规则，避免每次重新纠结）

| 文件 | 处理 |
|---|---|
| `CHANGELOG.md` / `README.md` / `USER-MANUAL.md` | **取上游版本**，然后把我们的条目重新插到顶部 |
| `package.json` 的 `version` | **取上游版本**，拼 `-fork.1` |
| `lib/client.js` / `lib/index.js` / `studio/app.js` | 逐块合并；**上游若已实现同一修复，优先取上游实现，并删掉我们的补丁** |
| `workflows/flux-*.json` / `qwen-image-21-t2i-*.json` | 对比上游 `longSide`：一致就取上游；不一致保留双方取值并复核三档是否仍递进 |
| `skills/*/SKILL.md` | 同上：上游已写的口径优先，我们只保留上游没有的说明 |

## 4. 本地功能清单（同步后逐项核对）

同步完必须确认下面这些**仍然存在**；若上游已原生实现，则删除我们的实现并在本表标注"已并入上游"。

| 能力 | 落点 | 状态 |
|---|---|---|
| 图生图支持 1–4 张参考图（工具 `ref_nodes` + 图片条多选） | `lib/index.js`、`lib/client.js`、`skills/image-generate` | 本地 |
| 档位矩阵请求失败可重试（不再永久「档位读取中…」） | `lib/client.js` `loadTierMatrix()` | 本地 |
| 图片条档位读 `tiersOf`（而非未分档的 `modesOf`） | `lib/client.js` | 本地 |
| 文生图补回档位选择并把 `tier=` 拼进命令行 | `lib/client.js` | 本地 |
| 图片三档长边统一 1152 / 1344 / 2048 | `workflows/*` + 用户目录清单 | 本地 |
| 画布分组筛选 + 组内排序 | `studio/app.js`、`studio/index.html`、`studio/app.css` | 本地 |
| 服装素材库（索引 + 按需下载 + 落画布） | `studio/garment-index.json`、`lib/index.js`、`studio/app.js` | 本地 |
| `smoke-tier-resolution` 只跑内置清单 | `scripts/smoke-tier-resolution.mjs` | 本地 |

## 5. 已知测试基线（不是我们引入的失败）

`npm run smoke` 里以下失败**在上游 1.19.0 原样存在**，同步后仍出现属正常，不要当回归：

- `smoke-skill-contract`：55 通过 / 6 失败（`story-short-generator` / `short-drama-series-*` 的文案与 state 断言）
- `smoke-image-prompt-skill`：31 通过 / 4 失败（`qwen-image-prompt-writing` 缺 frontmatter）

同步后如上下浮动，用 `git stash` 跑一遍上游基线做对照再判断。

## 6. 配置层优先原则

能用配置表达的，不要写进代码——冲突面最小：

- 实现选择：`~/.dsh/dsh-short-video-studio.json` 的 `preferred` / `tiers` / `strategies`
- 工作流分辨率、seed、quality：`~/.dsh/dsh-short-video-studio/workflows/*.json`（**不在仓库里**，同步完全不受影响）
- 只有"上游没有的能力"才进代码。
