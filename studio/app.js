import { markdownToHtml } from './markdown.js'

(function () {
  'use strict'

  const ROUTE_ROOT = '/dsh-short-video-studio'
  const TOKEN = window.__DSH_SVS_TOKEN__ || ''
  const params = new URLSearchParams(window.location.search)
  const sessionId = params.get('sessionId') || ''
  const workspaceId = params.get('workspaceId') || ''

  // ---- 主题：跟随 DSH 的浅色/深色 ----
  // 首屏由 index.html 的 inline 脚本定（?theme= 优先，其次系统偏好），这里只管**运行中**的跟随：
  // 宿主 lib/client.js 在 DSH 主题变化时 postMessage 过来。监听器在 load() 之前注册，
  // 所以即使画布数据加载失败，主题跟随仍然有效。
  const THEME_CHANNEL = 'dsh-short-video-studio'
  function applyTheme(t) {
    if (t !== 'light' && t !== 'dark') return
    if (document.documentElement.getAttribute('data-theme') === t) return
    document.documentElement.setAttribute('data-theme', t)
  }
  window.addEventListener('message', (e) => {
    // 只认同源消息；再用 channel + type 把主题消息和其他消息区分开
    if (e.origin !== window.location.origin) return
    const d = e.data
    if (d && d.channel === THEME_CHANNEL && d.type === 'theme') applyTheme(d.theme)
  })
  // 宿主没给 ?theme=（宿主没装主题服务，或本页被单独打开）时跟随系统，并在系统切换时跟着变
  if (!params.get('theme') && typeof matchMedia === 'function') {
    const mq = matchMedia('(prefers-color-scheme: dark)')
    const syncTheme = () => applyTheme(mq.matches ? 'dark' : 'light')
    syncTheme()
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', syncTheme)
  }

  const DEFAULT_GROUP = 'ungrouped'

  // 当前项目里出现过的分组（settings.groupOrder + 节点实际分组），供分组输入框的候选列表用
  let knownGroups = []
  // 标准组名（域/组，如 资产/角色卡）：从服务端字典来，仅用于输入补全，不改任何已有数据
  let groupDict = null
  async function loadGroupDict() {
    if (groupDict) return groupDict
    try {
      const d = await api('/groups')
      if (d && d.ok) {
        groupDict = d
        renderGroupDatalist()
      }
    } catch { /* 字典拿不到就只用已有分组，不阻断 */ }
    return groupDict
  }

  const el = {
    canvas: document.getElementById('canvas'),
    meta: document.getElementById('meta'),
    config: document.getElementById('config'),
    refresh: document.getElementById('refresh'),
    locate: document.getElementById('locate'),
    jump: document.getElementById('jump'),
    autofollow: document.getElementById('autofollow'),
    followToggle: document.getElementById('follow-toggle'),
    addUpload: document.getElementById('add-upload'),
    addAssets: document.getElementById('add-assets'),
    garmentLib: document.getElementById('garment-lib'),
    projects: document.getElementById('projects'),
    renameProject: document.getElementById('rename-project'),
    groupFilter: document.getElementById('group-filter'),
    sortBy: document.getElementById('sort-by'),
    layout: document.getElementById('layout'),
  }

  // 分组筛选 / 组内排序（按会话记忆；''=全部分组）
  // 排序键自带方向：order（自定义，无方向）/ created-desc / created-asc / title-asc / title-desc
  const VIEW_KEY = 'dsh-svs-view:' + sessionId
  const SORT_KEYS = ['order', 'created-desc', 'created-asc', 'title-asc', 'title-desc']
  // 视图布局：group＝按作用域/分组分段（默认，保留既有观感）；flat＝不分段，全量卡片按排序键一条序列
  const LAYOUTS = ['group', 'flat']
  let groupFilter = ''
  let sortKey = 'created-desc' // 默认：创建时间 ↓ 新→旧（新卡片在最上面）
  let layout = 'group'
  try {
    const saved = JSON.parse(localStorage.getItem(VIEW_KEY) || '{}')
    if (typeof saved.groupFilter === 'string') groupFilter = saved.groupFilter
    if (SORT_KEYS.includes(saved.sortKey)) sortKey = saved.sortKey
    if (LAYOUTS.includes(saved.layout)) layout = saved.layout
    // 兼容旧版：{sortBy:'created'} 没有方向字段 → 一律按「新→旧」迁移（不能默认成 asc）
    else if (['created', 'title'].includes(saved.sortBy)) {
      const dir = saved.sortDir === 'asc' ? 'asc' : 'desc'
      sortKey = saved.sortBy + '-' + dir
      if (!SORT_KEYS.includes(sortKey)) sortKey = 'created-desc'
    }
  } catch {}
  function saveView() {
    try { localStorage.setItem(VIEW_KEY, JSON.stringify({ groupFilter, sortKey, layout })) } catch {}
  }

  // 当前项目快照（配置面板 / 影响预览用）
  let currentProject = null

  // 最新主线节点 id（渲染时记录，供空白点击 / 顶部按钮 / 跟随模式定位）
  let latestMainNodeId = null
  // 跟随最新模式（checkbox）：勾选后进入画布自动定位 + 停留在画布时轮询新主线节点自动跟随
  const FOLLOW_KEY = 'dsh-svs-autofollow:' + sessionId
  let followEnabled = false
  let followInited = false
  let followTimer = null
  let lastMainIds = new Set()

  function apiUrl(action) {
    // action 可能自带 query（如 '/canvas/node?id=…'），此时用 & 拼接，避免第二个 ? 把 sessionId 吞进参数值
    const u = new URLSearchParams({ sessionId, workspaceId })
    return ROUTE_ROOT + '/api' + action + (action.includes('?') ? '&' : '?') + u.toString()
  }

  async function api(action, init) {
    const res = await fetch(apiUrl(action), {
      ...init,
      headers: { 'content-type': 'application/json', 'x-dsh-svs-token': TOKEN, ...(init?.headers || {}) },
    })
    if (!res.ok) {
      let msg = res.status
      try { msg = (await res.json()).message || msg } catch {}
      throw new Error(msg)
    }
    return res.json()
  }

  function mediaUrl(media) {
    const u = new URLSearchParams({ token: TOKEN, sessionId, workspaceId, path: media })
    return ROUTE_ROOT + '/media?' + u.toString()
  }

  /** 资产库缩略图地址（asset=<id> 由服务端从 .dsh-assets 解析伺服）。 */
  function assetMediaUrl(assetId) {
    const u = new URLSearchParams({ token: TOKEN, sessionId, workspaceId, asset: assetId })
    return ROUTE_ROOT + '/media?' + u.toString()
  }

  const ASSET_TYPE_LABEL = { character: '角色', scene: '场景', style: '风格锚点', clip: '视频片段', voice: '音频', text: '文本' }
  const ASSET_TYPE_ORDER = ['character', 'scene', 'style', 'clip', 'voice', 'text']
  // 载体（kind）与语义类别（type）是两个正交概念：kind 决定怎么存/怎么物化，type 决定分组。
  // 每个 kind 只允许一组 type，服务端也会校验（lib/assets.js TYPE_KINDS），这里保持一致，
  // 目的只是让下拉框一开始就不给出非法组合。
  const NODE_ASSET_KIND = { image: 'image', video: 'video', audio: 'audio', text: 'text', table: 'text' }
  const ASSET_TYPES_FOR_KIND = { image: ['character', 'scene', 'style'], video: ['clip'], audio: ['voice'], text: ['text'] }
  const ASSET_KIND_HINT = {
    image: '角色卡 / 场景卡 / 风格锚点',
    video: '视频片段',
    audio: '音频 / 声线参考',
    text: '文本（镜头表 / 分镜 / 提示词）',
  }
  // 手动上传：图片 + 音频。音频默认归到「voice refs」组（可作声线参考），用户仍可在对话框里改。
  const UPLOAD_IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif'
  const UPLOAD_ACCEPT = UPLOAD_IMAGE_ACCEPT + ',audio/*,video/mp4,video/quicktime,video/webm'
  const AUDIO_UPLOAD_GROUP = 'voice refs'
  const AUDIO_EXT_RE = /\.(wav|mp3|m4a|aac|flac|ogg|opus)$/i
  const UPLOAD_MAX_BYTES = 24 * 1024 * 1024

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  }

  function slugify(s) {
    return String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')
  }

  function renderTextContent(content) {
    // 完整 markdown 渲染（与 lib/index.js 共享 studio/markdown.js）：标题/表格/列表/引用/代码块/粗体等
    return '<div class="text-content">' + markdownToHtml(content) + '</div>'
  }

  // 分组名由流程 skill 自由定义，画布不做任何领域词汇映射，原样展示
  /** 组名的第一段 = 作用域（资产 / 系列 / E01 / EP / 其他）；无前缀归「其他」。 */
  function scopeOf(group) {
    const g = String(group == null ? '' : group)
    const i = g.indexOf('/')
    return i > 0 ? g.slice(0, i) : '其他'
  }
  /** 组名的第二段（去掉作用域前缀）。 */
  function groupLeaf(group) {
    const g = String(group == null ? '' : group)
    const i = g.indexOf('/')
    return i > 0 ? g.slice(i + 1) : g
  }

  /**
   * 时间排序用的键：createdAt 为主，缺失时回落到 order（与服务端 project.json 的迁移口径一致）。
   * 旧实现只看 createdAt，缺这个字段的历史节点全被当成 0 挤成一堆，看起来就像「没排」。
   */
  function createdKey(n) {
    return Number(n && n.createdAt) || Number(n && n.order) || 0
  }

  /** 卡片上的短时间戳（MM-DD HH:mm）；没有创建时间显示「—」。 */
  function shortTime(ts) {
    const t = Number(ts)
    if (!t) return '—'
    const d = new Date(t)
    const p = (v) => String(v).padStart(2, '0')
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
  }

  /** 悬停提示用的完整时间戳。 */
  function fullTime(ts) {
    const t = Number(ts)
    if (!t) return '这张卡没有 createdAt（时间排序时按 order 回退）'
    return new Date(t).toLocaleString('zh-CN', { hour12: false })
  }

  /**
   * 排序 / 筛选变化后重建视图：
   *  - 有快照就直接渲染；渲染抛错要报出来（旧实现静默 return，表现为「点了没反应」）
   *  - 没有快照（首次加载失败 / 还没加载完）就重新拉一次数据再渲染
   */
  function rerenderOrReload() {
    if (currentProject) {
      try {
        render(currentProject)
        return
      } catch (e) {
        console.error('[dsh-svs] 重建视图失败:', e)
        alertBox('重建画布视图失败：' + (e && e.message ? e.message : String(e)))
        return
      }
    }
    Promise.resolve(load()).catch((e) => {
      alertBox('刷新画布失败：' + (e && e.message ? e.message : String(e)))
    })
  }

  function groupTitle(group) {
    return group === DEFAULT_GROUP ? '未分组' : group
  }

  /** 分组输入框的候选列表（本项目已出现的分组），全页共享一个 datalist。 */
  /** 分组筛选下拉：'全部' + 每个已出现分组（保持 groupOrder 顺序）。 */
  function renderGroupFilter(list) {
    const sel = el.groupFilter
    if (!sel) return
    const groups = Array.isArray(list) ? list : knownGroups
    const cur = groupFilter
    sel.innerHTML = ''
    const all = document.createElement('option')
    all.value = ''
    all.textContent = '全部分组'
    sel.appendChild(all)
    // 按作用域分组展示（原生 optgroup）：资产 / 系列 / E01 / EP / 其他
    const byScope = new Map()
    for (const g of groups) {
      const sc = scopeOf(g)
      if (!byScope.has(sc)) byScope.set(sc, [])
      byScope.get(sc).push(g)
    }
    for (const [sc, list] of byScope) {
      const og = document.createElement('optgroup')
      og.label = sc
      for (const g of list) {
        const opt = document.createElement('option')
        opt.value = g
        opt.textContent = groupLeaf(g) + (sc === '其他' ? '' : '')
        og.appendChild(opt)
      }
      sel.appendChild(og)
    }
    // 记忆的分组已经不在了（改名 / 删空）→ 回退到「全部」
    sel.value = groups.includes(cur) ? cur : ''
    if (sel.value !== groupFilter) { groupFilter = sel.value; saveView() }
  }

  function renderGroupDatalist() {
    let dl = document.getElementById('dsh-svs-groups')
    if (!dl) {
      dl = document.createElement('datalist')
      dl.id = 'dsh-svs-groups'
      document.body.appendChild(dl)
    }
    dl.innerHTML = ''
    const seen = new Set()
    const push = (value, label) => {
      if (!value || seen.has(value)) return
      seen.add(value)
      const opt = document.createElement('option')
      opt.value = value
      if (label) opt.label = label
      dl.appendChild(opt)
    }
    // 本项目已有的分组优先（保持出现顺序）
    for (const g of knownGroups) push(g)
    // 再补标准组名（域/组），让新组按规范命名
    const std = (groupDict && groupDict.standard) || []
    for (const g of std) push(g, '标准分组')
  }

  // ---- 节点分区（主线优先预览）----
  // 主线：确认通过 / 等待确认的现行资产（默认，即非作废、非抽帧）。
  // 抽帧：extract_frame 抽出的末帧/首帧/检查帧（params.capability=image.from_video 或标题含 检查帧/抽帧/帧检查）。
  // 作废：用户在卡片上点的「作废」（params.deprecated），或流程里被替换/否定的旧版（标题含 废弃/作废/已弃用 等）。
  const FRAME_TITLE_RE = /(检查帧|抽帧|帧检查)/
  const DEPRECATED_TITLE_RE = /(废弃|作废|已弃用|superseded|obsolete)/i
  const TRUTHY = new Set([true, 1, 'true', '1', 'yes'])

  function nodeLane(node) {
    const p = node.params || {}
    const title = node.title || ''
    if (p.capability === 'image.from_video' || FRAME_TITLE_RE.test(title)) return 'frames'
    if (TRUTHY.has(p.deprecated) || node.status === 'deprecated' || node.status === 'rejected' || DEPRECATED_TITLE_RE.test(title)) return 'discard'
    return 'main'
  }

  function isFrameNode(node) {
    return nodeLane(node) === 'frames'
  }

  function askAi(text) {
    window.parent.postMessage({ channel: 'dsh-short-video-studio', type: 'ask-ai', text }, window.location.origin)
  }

  // ---- 页面内对话框（iframe 内原生 alert/confirm/prompt 可能被禁用，改用 DOM 自绘）----
  let _modalHost
  function ensureModalHost() {
    if (_modalHost && document.body.contains(_modalHost)) return _modalHost
    _modalHost = document.createElement('div')
    _modalHost.id = 'dsh-svs-modal'
    document.body.appendChild(_modalHost)
    return _modalHost
  }

  /** 自绘模态。opts = { okText, cancel }。resolve(true) 确认 / resolve(false) 取消。 */
  function modal(message, opts) {
    const o = opts || {}
    return new Promise((resolve) => {
      const host = ensureModalHost()
      host.innerHTML = ''
      host.className = 'svs-modal-host'
      const box = document.createElement('div')
      box.className = 'svs-modal'
      const p = document.createElement('p')
      p.textContent = message
      box.appendChild(p)
      const actions = document.createElement('div')
      actions.className = 'svs-modal-actions'
      const close = (val) => { host.remove(); resolve(val) }
      if (o.cancel) {
        const no = document.createElement('button')
        no.className = 'btn'
        no.textContent = '取消'
        no.onclick = () => close(false)
        actions.appendChild(no)
      }
      const yes = document.createElement('button')
      yes.className = 'btn btn-accent'
      yes.textContent = o.okText || '确定'
      yes.onclick = () => close(true)
      actions.appendChild(yes)
      box.appendChild(actions)
      host.appendChild(box)
    })
  }

  const confirmBox = (message) => modal(message, { okText: '删除', cancel: true })
  const alertBox = (message) => modal(message, { okText: '知道了' })

  // ---- 自绘大对话框（上传分组 / 资产库取用），返回 body / 底部按钮栏 / close ----
  function openDialog(titleText) {
    const host = document.createElement('div')
    host.className = 'dialog-host'
    const box = document.createElement('div')
    box.className = 'dialog'
    const head = document.createElement('div')
    head.className = 'dialog-title'
    const t = document.createElement('span')
    t.textContent = titleText
    const x = document.createElement('button')
    x.className = 'btn dialog-x'
    x.textContent = '✕'
    x.title = '关闭'
    const body = document.createElement('div')
    body.className = 'dialog-body'
    const foot = document.createElement('div')
    foot.className = 'dialog-actions'
    head.appendChild(t)
    head.appendChild(x)
    box.appendChild(head)
    box.appendChild(body)
    box.appendChild(foot)
    host.appendChild(box)
    document.body.appendChild(host)
    const close = () => host.remove()
    x.addEventListener('click', close)
    return { body, foot, close }
  }

  function dialogBtn(text, onClick, cls) {
    const b = document.createElement('button')
    b.className = 'btn' + (cls ? ' ' + cls : '')
    b.type = 'button'
    b.textContent = text
    b.addEventListener('click', onClick)
    return b
  }

  // ---- 项目配置（STEP 0）：画布「⚙ 配置」面板 ---------------------------------
  // 真相源是项目 settings（服务端 applyProjectConfig）；面板只是它的编辑投影。
  const CONFIG_FLOW_OPTIONS = [
    ['story', 'story（单片故事）'],
    ['series', 'series（连续短剧单集）'],
    ['brand', 'brand（品牌宣传）'],
    ['ecommerce', 'ecommerce（电商）'],
    ['free', 'free（自由）'],
  ]
  const CONFIG_STYLE_OPTIONS = [
    ['', '（未设）'],
    ['cinematic-live-action', '电影真人写实'],
    ['pixar-3d', '皮克斯感 3D'],
    ['ghibli-2d', '吉卜力 2D'],
    ['anime-cel', '日式二次元赛璐璐'],
    ['ink-wash-oriental', '水墨东方古风'],
    ['comic-halftone', '欧美漫画半调'],
    ['guofeng-xianxia', '国风仙侠 3D'],
  ]
  const CONFIG_FIELD_DEFS = [
    { key: 'flow', label: '片型 flow', type: 'select', options: CONFIG_FLOW_OPTIONS, note: '决定启用哪些流程门' },
    { key: 'aspectRatio', label: '画幅', type: 'text', list: ['16:9', '9:16', '1:1', '4:3'] },
    { key: 'duration', label: '总时长', type: 'text', list: ['30 秒', '60 秒', '90 秒', '120 秒'] },
    { key: 'audioMode', label: '音频模式', type: 'select', options: [['silent', 'silent（静音）'], ['dialogue-led', 'dialogue-led（对白）'], ['narration-led', 'narration-led（旁白）']] },
    { key: 'mode', label: '视频档位', type: 'select', options: [['fast', 'fast'], ['balanced', 'balanced'], ['quality', 'quality']] },
    { key: 'imageTier', label: '图片档位', type: 'select', options: [['fast', 'fast'], ['balanced', 'balanced'], ['quality', 'quality']] },
    { key: 'delivery', label: '交付画质', type: 'select', options: [['native', '原生'], ['upscale1080', '1080 超分'], ['upscale2k', '2K 超分'], ['upscale4k', '4K 超分'], ['regen2k', '2K 重生成'], ['fps48', '48fps 补帧']] },
    { key: 'characterCardVariant', label: '角色卡版本', type: 'select', options: [['single', '单视图'], ['three', '三视图（fast 档不可用）']] },
    { key: 'voicePlan', label: '声线方案', type: 'select', options: [['existing', 'existing（复用/补建）'], ['audition', 'audition（重新试镜）'], ['text-only', 'text-only（无锚点）']] },
    { key: 'subtitles', label: '画面内字幕', type: 'select', options: [['none', '无'], ['burned-in', '画面内烧字']] },
    { key: 'language', label: '语言', type: 'select', options: [['auto', '自动'], ['zh', '中文'], ['en', 'English']] },
    { key: 'style', label: '视觉风格', type: 'select', options: CONFIG_STYLE_OPTIONS },
    { key: 'bgmMode', label: 'BGM 模式', type: 'select', options: [['none', 'none'], ['in-model', 'in-model（H3 逐镜自带）']] },
    { key: 'reviewMode', label: '审查节奏', type: 'select', options: [['per-shot', 'per-shot（逐镜确认）'], ['batch', 'batch（全部渲完一次确认）']] },
    { key: 'shotGate', label: '逐镜自检门', type: 'select', options: [['verdict', 'verdict（必须 pass）'], ['frames', 'frames（只抽帧）'], ['off', 'off（关闭）']] },
  ]
  const CONFIG_LABELS = Object.fromEntries(CONFIG_FIELD_DEFS.map((d) => [d.key, d.label]))
  const CONFIG_BREAKING = new Set(['flow', 'aspectRatio', 'duration', 'audioMode', 'delivery', 'characterCardVariant', 'voicePlan', 'subtitles', 'language', 'style', 'bgmMode'])

  function openConfigPanel() {
    ;(async () => {
      const project = currentProject || await api('/canvas')
      const settings = project.settings || {}
      const dlg = openDialog('项目配置（STEP 0）')
      const note = document.createElement('p')
      note.className = 'form-note'
      note.textContent = settings.configured
        ? `配置版本 rev ${settings.rev || 0} · 更新者 ${(settings.meta || {}).updatedBy || 'default'}。改动会立即成为后续生成与门的真相源。`
        : '尚未建配置卡。保存后即建卡；未建卡前首次生成会被配置门拒绝一次。'
      dlg.body.appendChild(note)

      const grid = document.createElement('div')
      grid.className = 'config-grid'
      dlg.body.appendChild(grid)
      const inputs = {}
      for (const def of CONFIG_FIELD_DEFS) {
        const row = document.createElement('label')
        row.className = 'config-row'
        const lab = document.createElement('span')
        lab.className = 'config-label'
        lab.textContent = def.label
        row.appendChild(lab)
        let ctrl
        if (def.type === 'select') {
          ctrl = document.createElement('select')
          for (const [v, t] of def.options) {
            const o = document.createElement('option')
            o.value = v
            o.textContent = t
            ctrl.appendChild(o)
          }
          const cur = settings[def.key] == null ? '' : String(settings[def.key])
          // 自定义值（如用户自建风格 id）不在选项里时补一个，避免保存时被静默改回默认
          if (!def.options.some(([v]) => v === cur)) {
            const o = document.createElement('option')
            o.value = cur
            o.textContent = (cur || '（空）') + '（当前值）'
            ctrl.insertBefore(o, ctrl.firstChild)
          }
          ctrl.value = cur
          if (ctrl.value === '' && def.options.length) ctrl.value = def.options[0][0]
        } else {
          ctrl = document.createElement('input')
          ctrl.type = 'text'
          ctrl.value = settings[def.key] == null ? '' : String(settings[def.key])
          if (def.list) {
            const listId = 'svs-config-list-' + def.key
            ctrl.setAttribute('list', listId)
            const dl = document.createElement('datalist')
            dl.id = listId
            for (const v of def.list) {
              const o = document.createElement('option')
              o.value = v
              dl.appendChild(o)
            }
            row.appendChild(dl)
          }
        }
        ctrl.dataset.key = def.key
        row.appendChild(ctrl)
        if (def.note) {
          const n = document.createElement('span')
          n.className = 'config-note'
          n.textContent = def.note
          row.appendChild(n)
        }
        inputs[def.key] = ctrl
        grid.appendChild(row)
      }
      const locked = new Set(Array.isArray(settings.meta?.locked) ? settings.meta.locked : [])
      for (const k of locked) {
        if (inputs[k]) {
          inputs[k].disabled = true
          inputs[k].title = '系列圣经锁定字段：请在系列层修改'
        }
      }
      // fast 档禁用三视图
      const syncFast = () => {
        const isFast = inputs.mode.value === 'fast'
        const three = inputs.characterCardVariant.querySelector('option[value="three"]')
        if (three) three.disabled = isFast
        if (isFast && inputs.characterCardVariant.value === 'three') inputs.characterCardVariant.value = 'single'
      }
      inputs.mode.addEventListener('change', syncFast)
      syncFast()

      dlg.foot.appendChild(dialogBtn('取消', dlg.close))
      const save = dialogBtn('保存配置', async () => {
        const patch = {}
        for (const def of CONFIG_FIELD_DEFS) {
          const v = String(inputs[def.key].value || '').trim()
          const cur = settings[def.key] == null ? '' : String(settings[def.key])
          if (v !== cur) patch[def.key] = v
        }
        if (!Object.keys(patch).length) {
          dlg.close()
          alertBox('没有改动')
          return
        }
        const breaking = Object.keys(patch).filter((k) => CONFIG_BREAKING.has(k))
        const hasArtifacts = (project.nodes || []).some((n) => !n.params?.configCard)
        if ((breaking.length || patch.flow) && hasArtifacts) {
          const ok = await modal(
            '将改动：' + Object.keys(patch).map((k) => CONFIG_LABELS[k] || k).join(' / ') +
            '\n这会改变后续生成与已有产物的有效性；已出片段不会自动删除。仍然保存？',
            { okText: '仍然保存', cancel: true },
          )
          if (!ok) return
        }
        save.disabled = true
        try {
          await api('/canvas/state', {
            method: 'POST',
            body: JSON.stringify({ patch, expectedRev: settings.configured ? (settings.rev || 0) : undefined }),
          })
          dlg.close()
          await load()
        } catch (e) {
          save.disabled = false
          alertBox('保存失败：' + (e.message || String(e)) + '\n（如果提示配置已被更新，请关闭后刷新再改）')
        }
      }, 'btn-accent')
      dlg.foot.appendChild(save)
    })().catch((e) => alertBox('打开配置失败：' + (e.message || String(e))))
  }


  /** 读取本地文件为 base64 dataURL。 */
  function readFileDataUrl(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader()
      fr.onload = () => resolve(fr.result)
      fr.onerror = () => reject(new Error('读取失败：' + file.name))
      fr.readAsDataURL(file)
    })
  }

  /** 本地文件是不是音频（mime 优先，浏览器对个别扩展名给空 type 时再看扩展名）。 */
  function isAudioFile(file) {
    return /^audio\//i.test(String((file && file.type) || '')) || AUDIO_EXT_RE.test(String((file && file.name) || ''))
  }

  /**
   * 手动添加资产 ①：从本机选图/音频上传 → 画布资产卡。
   * 先选文件，再弹「分组」框（可留空 = 未分组，之后每张卡仍可单独改分组）；
   * 入库保持可选——需要跨会话复用再点卡片上的「入库」。
   */
  async function chooseFilesAndUpload() {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = UPLOAD_ACCEPT
    input.multiple = true
    input.addEventListener('change', async () => {
      const files = Array.from(input.files || [])
      if (!files.length) return
      const okFiles = files.filter((f) => f.size <= UPLOAD_MAX_BYTES)
      const skipped = files.filter((f) => f.size > UPLOAD_MAX_BYTES).map((f) => f.name)
      if (!okFiles.length) {
        alertBox('所选素材均超过 24MB，无法上传。')
        return
      }
      const picked = await pickGroupForUpload(okFiles)
      if (!picked) return // 用户取消

      let reading = []
      for (const f of okFiles) {
        try {
          reading.push({ filename: f.name, dataUrl: await readFileDataUrl(f) })
        } catch (e) {
          skipped.push(f.name + '（' + e.message + '）')
        }
      }
      if (!reading.length) {
        alertBox('没有可上传的素材。')
        return
      }
      try {
        const d = await api('/canvas/upload', {
          method: 'POST',
          body: JSON.stringify({ files: reading, group: picked.group }),
        })
        const added = Array.isArray(d.added) ? d.added : []
        let msg = '已添加 ' + added.length + ' 个素材卡'
        if (added.length) msg += '：' + added.map((x) => x.title).join('、')
        const problems = (d.errors || []).map((e) => (e.filename || '?') + '（' + e.message + '）').concat(skipped)
        if (problems.length) msg += '\n失败 ' + problems.length + ' 项：' + problems.join('；')
        alertBox(msg)
      } catch (e) {
        alertBox('上传失败：' + (e.message || String(e)))
      }
      await load()
    })
    input.click()
  }

  /** 上传前选分组的小对话框：resolve(null)=取消，否则 { group }（''=未分组）。 */
  function pickGroupForUpload(files) {
    const fileNames = files.map((f) => f.name)
    // 纯音频上传默认落到 voice refs（声线参考）；混传时留空，让用户自己决定。
    const audioOnly = files.length > 0 && files.every(isAudioFile)
    return new Promise((resolve) => {
      const dlg = openDialog('上传 ' + fileNames.length + ' 个素材到画布')
      const list = document.createElement('ul')
      list.className = 'file-list'
      for (const n of fileNames.slice(0, 20)) {
        const li = document.createElement('li')
        li.textContent = n
        list.appendChild(li)
      }
      if (fileNames.length > 20) {
        const li = document.createElement('li')
        li.textContent = '…等共 ' + fileNames.length + ' 个'
        list.appendChild(li)
      }
      dlg.body.appendChild(list)

      const lbl = document.createElement('label')
      lbl.className = 'field-label'
      const videoOnly = files.length > 0 && files.every((f) => /\.(mp4|mov|webm)$/i.test(f.name))
      lbl.textContent = '分组（可留空 = 未分组；音频默认归到「' + AUDIO_UPLOAD_GROUP + '」' + (videoOnly ? '；视频建议单独一组，方便拼接时挑选' : '') + '，之后每张卡仍可单独改分组）'
      const groupInput = document.createElement('input')
      groupInput.type = 'text'
      groupInput.setAttribute('list', 'dsh-svs-groups')
      groupInput.placeholder = audioOnly ? AUDIO_UPLOAD_GROUP : '未分组'
      groupInput.value = audioOnly ? AUDIO_UPLOAD_GROUP : ''
      dlg.body.appendChild(lbl)
      dlg.body.appendChild(groupInput)
      const note = document.createElement('p')
      note.className = 'form-note'
      note.textContent = '上传即成为画布上的素材卡：图片可作 ref 参考图，音频可作声线参考；需要跨会话复用时可再点卡上的「入库」。'
      dlg.body.appendChild(note)

      const cancel = dialogBtn('取消', () => { dlg.close(); resolve(null) })
      dlg.foot.appendChild(cancel)
      const go = dialogBtn('上传', () => { dlg.close(); resolve({ group: groupInput.value.trim() }) }, 'btn-accent')
      dlg.foot.appendChild(go)
      groupInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); go.click() }
        if (e.key === 'Escape') cancel.click()
      })
      groupInput.focus()
    })
  }

  /** 编辑 image 资产卡：选一张本地图片替换该节点图片（保留节点 id / 标题 / 分组）。 */
  function replaceImageByUpload(node) {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = UPLOAD_IMAGE_ACCEPT
    input.addEventListener('change', async () => {
      const f = (input.files || [])[0]
      if (!f) return
      if (f.size > UPLOAD_MAX_BYTES) {
        alertBox('图片超过 24MB 上限，请压缩后再试。')
        return
      }
      let dataUrl
      try {
        dataUrl = await readFileDataUrl(f)
      } catch (e) {
        alertBox('读取失败：' + (e.message || String(e)))
        return
      }
      try {
        const d = await api('/canvas/node/replace-image', {
          method: 'POST',
          body: JSON.stringify({ nodeId: node.id, filename: f.name, dataUrl }),
        })
        let msg = '已用本地上传替换「' + (node.title || node.id) + '」的图片'
        if (d.assetIdCleared) {
          msg += '\n该卡此前已入库（' + d.prevAssetId + '），替换后已解除绑定；需要继续跨会话复用请重新点「入库」登记为新版本。'
        }
        alertBox(msg)
      } catch (e) {
        alertBox('替换失败：' + (e.message || String(e)))
      }
      await load()
    })
    input.click()
  }

  /** 手动添加资产 ②：从跨会话资产库带缩略图取用 / 删除。 */
  // ---- 项目总览（只读）------------------------------------------------------
  // 项目 = 一个 DSH 会话 = 一份画布。新建/删除会话属于宿主，插件不代做，
  // 这里只列出本工作区所有画布并给出摘要，点卡片只提示到会话列表切换。
  async function openProjects() {
    const dlg = openDialog('项目总览 · 本工作区的画布（只读）')
    const body = dlg.body
    const foot = dlg.foot
    let list = []
    try {
      const d = await api('/projects')
      list = (d && d.projects) || []
    } catch (e) {
      body.innerHTML = '<p class="lib-empty-hint">读取项目失败：' + escapeHtml(e.message || String(e)) + '</p>'
      foot.appendChild(dialogBtn('关闭', () => dlg.close()))
      return
    }
    if (!list.length) {
      body.innerHTML = '<p class="lib-empty-hint">还没有任何画布项目。新建一个会话后打开「画布」即可开始。</p>'
      foot.appendChild(dialogBtn('关闭', () => dlg.close()))
      return
    }
    const wrap = document.createElement('div')
    wrap.className = 'project-list'
    for (const p of list) {
      const cur = p.sessionId === sessionId
      const card = document.createElement('button')
      card.type = 'button'
      card.className = 'project-card' + (cur ? ' on' : '')
      card.title = cur ? '当前项目' : '在左侧会话列表选择该会话即可打开'
      const top = document.createElement('div')
      top.className = 'project-top'
      const name = document.createElement('strong')
      name.textContent = p.title || (p.latestTitle ? p.latestTitle : ('未命名 · ' + p.sessionId.slice(0, 8)))
      const badge = document.createElement('span')
      badge.className = 'project-badge'
      badge.textContent = (p.flow || 'free') + (cur ? ' · 当前' : '')
      top.appendChild(name)
      top.appendChild(badge)
      const meta = document.createElement('div')
      meta.className = 'project-meta'
      const scopeTxt = Object.entries(p.scopes || {}).map(([k, v]) => k + ' ' + v).join(' · ') || '空画布'
      meta.textContent = p.nodes + ' 节点 · ' + scopeTxt
      const sub = document.createElement('div')
      sub.className = 'project-sub'
      sub.textContent = '会话 ' + p.sessionId.slice(0, 8) + (p.title && p.latestTitle ? ' · 最新 ' + p.latestTitle : '') + ' · ' + new Date(p.updatedAt || Date.now()).toLocaleString()
      card.appendChild(top)
      card.appendChild(meta)
      card.appendChild(sub)
      card.onclick = () => {
        if (cur) { dlg.close(); return }
        alertBox('这是只读总览，不会自动切换项目。\n请在左侧会话列表选择会话「' + p.sessionId.slice(0, 8) + '」后打开画布。\n\n（新建/删除项目同样在会话列表里操作）')
      }
      wrap.appendChild(card)
    }
    body.appendChild(wrap)
    const hint = document.createElement('p')
    hint.className = 'lib-empty-hint'
    hint.textContent = '新建 / 删除项目 = 新建 / 删除 DSH 会话（属于宿主，插件不代做）；这里只做只读总览与定位提示。'
    foot.appendChild(hint)
    foot.appendChild(dialogBtn('关闭', () => dlg.close()))
  }

  // ---- 服装素材库（内置索引 + 按需下载；来源 paipiange/nvzhuang，MIT）----------
  const GARMENT_KINDS = [['real', '写实服装'], ['anime', '动漫服装']]
  const GARMENT_RAW = 'https://raw.githubusercontent.com/paipiange/nvzhuang/main'
  const GARMENT_DIRS = { real: 'assets/img', anime: 'assets/anime/img' }

  async function openGarmentLibrary() {
    const dlg = openDialog('服装素材库 · 点图加入画布')
    const body = dlg.body
    const foot = dlg.foot
    const view = { gender: 'female', kind: 'real', category: '', query: '' }
    // 本次面板里已加入画布的：key=`kind:id` → { nodeId, title }；再点一次 = 从画布移除
    const added = new Map()
    let index = null
    let statusText = ''
    let statusEl = null

    function setStatus(msg) {
      statusText = msg || ''
      if (!statusEl) {
        statusEl = document.createElement('p')
        statusEl.className = 'garment-status'
      }
      statusEl.textContent = statusText
      statusEl.style.display = statusText ? '' : 'none'
      if (body.firstChild && body.firstChild !== statusEl) body.insertBefore(statusEl, body.firstChild)
      else if (!statusText) { /* 空状态不占位 */ }
    }

    // 前缀 → 分类（索引里 categories 提供 key/name/prefix；索引未给 prefix 时按 id 前三位兜底）
    const PREFIX_CAT = { SPR: 'spring', SUM: 'summer', AUT: 'autumn', WIN: 'winter', PTY: 'party', SWM: 'swimwear', LNG: 'lingerie', SXY: 'sexy' }
    const catOf = (id) => {
      const pre = String(id).split('-')[0].toUpperCase()
      const hit = (index && index.categories || []).find((c) => (c.prefix || '').toUpperCase() === pre)
      return (hit && hit.key) || PREFIX_CAT[pre] || ''
    }
    const catName = (key) => {
      const hit = (index && index.categories || []).find((c) => c.key === key)
      return (hit && hit.name) || key
    }
    const listOf = () => ((index && index[view.gender]) || {})[view.kind] || []
    const metaOf = (id) => ((index && index.meta) || {})[id] || {}
    const matchQuery = (id) => {
      if (!view.query) return true
      const q = view.query.toUpperCase()
      if (String(id).toUpperCase().includes(q)) return true
      const m = metaOf(id)
      const hay = [m.title || '', ...(m.keywords || [])].join(' ').toUpperCase()
      return hay.includes(q)
    }
    const rowsFor = (catKey) => listOf().filter((id) => (catKey ? catOf(id) === catKey : true) && matchQuery(id))

    function chip(label, active, onClick, opts = {}) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'garment-chip' + (active ? ' on' : '')
      b.textContent = label
      if (opts.title) b.title = opts.title
      if (opts.disabled) {
        b.disabled = true
        b.classList.add('off')
        b.textContent = label + '（暂无）'
      } else {
        b.addEventListener('click', onClick)
      }
      return b
    }

    function filterRow(label, chips) {
      const row = document.createElement('div')
      row.className = 'garment-row'
      const lb = document.createElement('span')
      lb.className = 'garment-label'
      lb.textContent = label
      row.appendChild(lb)
      const wrap = document.createElement('div')
      wrap.className = 'garment-chips'
      chips.forEach((c) => wrap.appendChild(c))
      row.appendChild(wrap)
      return row
    }

    function paint() {
      body.innerHTML = ''
      foot.innerHTML = ''
      statusEl = document.createElement('p')
      statusEl.className = 'garment-status'
      statusEl.textContent = statusText
      statusEl.style.display = statusText ? '' : 'none'
      body.appendChild(statusEl)

      // 1) 性别：女装（有素材）/ 男装（预留，禁用并标注暂无）
      const genders = (index && index.genders) || [{ key: 'female', name: '女装' }, { key: 'male', name: '男装' }]
      body.appendChild(filterRow('性别', genders.map((g) => {
        const n = ((index && index[g.key]) || {}).real || []
        const count = n.length + ((((index && index[g.key]) || {}).anime) || []).length
        return chip(g.name + (count ? ' ' + count : ''), view.gender === g.key, () => { view.gender = g.key; view.category = ''; paint() }, { disabled: !count, title: g.note || '' })
      })))

      // 2) 图库：写实 / 动漫
      body.appendChild(filterRow('图库', [
        chip('写实 ' + (index && index[view.gender] ? index[view.gender].real.length : 0), view.kind === 'real', () => { view.kind = 'real'; paint() }),
        chip('动漫 ' + (index && index[view.gender] ? index[view.gender].anime.length : 0), view.kind === 'anime', () => { view.kind = 'anime'; paint() }),
      ]))

      // 3) 分类：全部 + 8 类（带数量，选中高亮）
      const cats = (index && index.categories) || []
      body.appendChild(filterRow('分类', [
        chip('全部 ' + listOf().length, view.category === '', () => { view.category = ''; paint() }),
        ...cats.map((c) => {
          const n = listOf().filter((id) => catOf(id) === c.key).length
          return chip(c.name + (n ? ' ' + n : ''), view.category === c.key, () => { view.category = c.key; paint() }, { disabled: !n })
        }),
      ]))

      // 4) 搜索
      const srow = document.createElement('div')
      srow.className = 'garment-row'
      const slb = document.createElement('span')
      slb.className = 'garment-label'
      slb.textContent = '搜索'
      srow.appendChild(slb)
      const input = document.createElement('input')
      input.type = 'search'
      input.className = 'garment-search'
      input.placeholder = '编号（AUT-0001）或名称/关键词（denim / 秋装 …）'
      input.value = view.query
      let timer = null
      input.addEventListener('input', () => {
        view.query = input.value.trim().toUpperCase()
        clearTimeout(timer)
        timer = setTimeout(grid, 120)
      })
      srow.appendChild(input)
      body.appendChild(srow)

      const g = document.createElement('div')
      g.className = 'garment-grid'
      body.appendChild(g)
      const hint = document.createElement('p')
      hint.className = 'lib-empty-hint'
      hint.textContent = '来源 ' + ((index && index.source) || 'paipiange/nvzhuang') + ' · ' + ((index && index.license) || 'MIT') + ' · 点图加入画布「服装素材」组，可作为图生图的服装参考'
      foot.appendChild(hint)
      foot.appendChild(dialogBtn('关闭', () => dlg.close()))
      grid()

      function grid() {
        g.innerHTML = ''
        const ids = rowsFor(view.category)
        if (!ids.length) {
          const e = document.createElement('p')
          e.className = 'lib-empty-hint'
          e.textContent = '没有匹配的素材' + (view.query ? '（搜索：' + view.query + '）' : '')
          g.appendChild(e)
          return
        }
        for (const id of ids.slice(0, 300)) {
          const cell = document.createElement('button')
          cell.type = 'button'
          cell.className = 'garment-cell'
          cell.dataset.garmentId = id
          const rec = added.get(view.kind + ':' + id)
          if (rec) {
            cell.classList.add('done')
            cell.title = id + ' 已加入画布（点一下移除）'
          }
          const m = metaOf(id)
          if (!rec) cell.title = (m.title ? m.title + '\n' : '') + id + (view.category ? '' : '\n' + catName(catOf(id))) + '\n点一下加入画布'
          const img = document.createElement('img')
          img.loading = 'lazy'
          img.alt = id
          // 本地缓存优先（整库同步过就完全离线）；没缓存再回退原站
          const remoteSrc = GARMENT_RAW + '/' + (view.kind === 'anime' ? 'assets/anime/img' : 'assets/img') + '/' + id + '.webp'
          const localSrc = ROUTE_ROOT + '/api/garment/image?kind=' + (view.kind === 'anime' ? 'anime' : 'real') + '&id=' + encodeURIComponent(id)
          img.src = localSrc
          img.addEventListener('error', () => {
            if (img.dataset.fallback) return
            img.dataset.fallback = '1'
            img.src = remoteSrc
          })
          const cap = document.createElement('span')
          cap.textContent = m.title || id
          const sub = document.createElement('em')
          sub.textContent = id + (view.category ? '' : ' · ' + catName(catOf(id)))
          cell.appendChild(img)
          cell.appendChild(cap)
          cell.appendChild(sub)
          cell.addEventListener('click', () => toggleGarment(view.kind, id, cell))
          g.appendChild(cell)
        }
        if (ids.length > 300) {
          const p2 = document.createElement('p')
          p2.className = 'lib-empty-hint'
          p2.textContent = '只显示前 300 个（用分类或搜索缩小范围）'
          g.appendChild(p2)
        }
      }
    }

    /** 点一下加入画布；已加入的再点一下 = 从画布移除（可撤销）。 */
    async function toggleGarment(k, id, cell) {
      const key = k + ':' + id
      const rec = added.get(key)
      if (rec) {
        if (!(await confirmBox('从画布移除「' + (rec.title || id) + '」？'))) return
        cell.disabled = true
        cell.classList.add('busy')
        try {
          await api('/canvas/node?id=' + encodeURIComponent(rec.nodeId), { method: 'DELETE' })
          added.delete(key)
          cell.classList.remove('done', 'busy')
          cell.disabled = false
          cell.title = id + '\n点一下加入画布'
          setStatus('已移除 ' + id + '（画布上对应节点已删除）')
          await load()
        } catch (e) {
          cell.disabled = false
          cell.classList.remove('busy')
          alertBox('移除失败：' + (e.message || String(e)))
        }
        return
      }

      cell.disabled = true
      cell.classList.add('busy')
      try {
        const r = await api('/garment/to-canvas', { method: 'POST', body: JSON.stringify({ id, kind: k, gender: view.gender, title: (metaOf(id).title || '服装 ' + id) }) })
        added.set(key, { nodeId: r.nodeId, title: r.title || id })
        cell.classList.remove('busy')
        cell.classList.add('done')
        cell.disabled = false
        cell.title = id + ' 已加入画布（点一下移除）'
        setStatus('已加入「' + (r.title || id) + '」→ 画布「服装素材」组（共 ' + added.size + ' 件，点已加入的图可移除）')
        // 画布当前按别的分组筛选时，加入的卡是看不见的 → 自动切到「服装素材」并定位第一件
        if (groupFilter && groupFilter !== (r.group || '服装素材')) {
          groupFilter = r.group || '服装素材'
          saveView()
          if (el.groupFilter) el.groupFilter.value = groupFilter
        }
        await load()
        locateNode(r.nodeId, { smooth: false })
      } catch (e) {
        cell.disabled = false
        cell.classList.remove('busy')
        alertBox('加入失败：' + (e.message || String(e)))
      }
    }

    body.innerHTML = '<p class="lib-empty-hint">读取素材索引…</p>'
    try {
      index = await api('/garment/list')
    } catch (e) {
      body.innerHTML = '<p class="lib-empty-hint">读取服装索引失败：' + escapeHtml(e.message || String(e)) + '</p>'
      foot.appendChild(dialogBtn('关闭', () => dlg.close()))
      return
    }
    paint()
  }

  async function openAssetLibrary() {
    const dlg = openDialog('跨会话资产库 · 点卡片加入画布')
    const body = dlg.body
    const foot = dlg.foot

    async function render() {
      body.innerHTML = ''
      foot.innerHTML = ''
      let assets = []
      try {
        const d = await api('/assets')
        assets = (d && d.assets) || []
      } catch (e) {
        const p = document.createElement('p')
        p.className = 'lib-empty-hint'
        p.textContent = '读取资产库失败：' + (e.message || String(e))
        body.appendChild(p)
        foot.appendChild(dialogBtn('关闭', () => dlg.close()))
        return
      }

      if (!assets.length) {
        const p = document.createElement('p')
        p.className = 'lib-empty-hint'
        p.innerHTML = '资产库还是空的。<br>画布上的图片、视频、音频、文本卡片都能点「入库」登记（选类型 + 填名字：中文 / 英文 / 拼音都可以），<br>之后任意会话都能从这里直接取用到画布；图片类还能直接当 ref 参考图，音频可作声线参考。'
        body.appendChild(p)
        foot.appendChild(dialogBtn('完成', () => dlg.close()))
        return
      }

      const grid = document.createElement('div')
      grid.className = 'asset-grid'
      const sorted = [...assets].sort((a, b) => {
        const ta = ASSET_TYPE_ORDER.indexOf(a.type)
        const tb = ASSET_TYPE_ORDER.indexOf(b.type)
        return (ta < 0 ? 99 : ta) - (tb < 0 ? 99 : tb) || String(a.name || '').localeCompare(String(b.name || ''), 'zh')
      })
      let lastType = ''
      for (const a of sorted) {
        if (a.type !== lastType) {
          lastType = a.type
          const h = document.createElement('div')
          h.className = 'asset-group-title'
          const stateLabel = a.displayState || a.state
          h.textContent = (ASSET_TYPE_LABEL[a.type] || a.type) + ' · ' + (stateLabel && stateLabel !== 'default' ? stateLabel + ' ' : '') + sorted.filter((x) => x.type === a.type).length
          grid.appendChild(h)
        }
        const card = document.createElement('div')
        card.className = 'asset-card'
        card.dataset.assetId = a.id

        const kind = a.kind || (a.type === 'voice' ? 'audio' : 'image')
        const thumb = document.createElement('div')
        thumb.className = 'thumb'
        if (kind === 'text') {
          // 文本资产没有文件：显示正文摘要（取首几行，超出用省略号）
          const pre = document.createElement('div')
          pre.className = 'text-preview'
          const t = String(a.text || '').replace(/\s+/g, ' ').trim()
          pre.textContent = t.length > 180 ? t.slice(0, 180) + '…' : (t || '（空文本）')
          thumb.appendChild(pre)
        } else if (kind === 'audio') {
          // 音频资产（type=voice）：给一个可直接试听的播放器 + 载体角标
          const media = document.createElement('audio')
          media.controls = true
          media.preload = 'metadata'
          media.src = assetMediaUrl(a.id)
          media.onerror = () => {
            media.remove()
            const m = document.createElement('span')
            m.className = 'missing'
            m.textContent = '🎧 音频缺失'
            thumb.appendChild(m)
          }
          thumb.appendChild(media)
          const badge = document.createElement('span')
          badge.className = 'kind-badge'
          badge.textContent = '🎧 音频'
          thumb.appendChild(badge)
        } else {
          const media = kind === 'video' ? document.createElement('video') : document.createElement('img')
          if (kind === 'video') {
            media.muted = true
            media.playsInline = true
            media.preload = 'metadata'
            media.controls = false
          } else {
            media.loading = 'lazy'
          }
          media.alt = a.id || ''
          media.src = assetMediaUrl(a.id)
          media.onerror = () => {
            media.remove()
            const m = document.createElement('span')
            m.className = 'missing'
            m.textContent = kind === 'video' ? '🎬 视频缺失' : '🖼 图缺失'
            thumb.appendChild(m)
          }
          thumb.appendChild(media)
          if (kind === 'video') {
            const badge = document.createElement('span')
            badge.className = 'kind-badge'
            badge.textContent = '🎬 视频'
            thumb.appendChild(badge)
          }
        }
        card.appendChild(thumb)

        const info = document.createElement('div')
        info.className = 'info'
        const tag = document.createElement('span')
        tag.className = 'asset-tag ' + (a.type || '')
        tag.textContent = ASSET_TYPE_LABEL[a.type] || a.type || 'asset'
        info.appendChild(tag)
        const name = document.createElement('div')
        name.className = 'name'
        name.textContent = a.displayName || a.name || a.id
        info.appendChild(name)
        const idLine = document.createElement('div')
        idLine.className = 'id'
        idLine.textContent = a.id
        info.appendChild(idLine)
        card.appendChild(info)

        const acts = document.createElement('div')
        acts.className = 'actions'
        const addBtn = dialogBtn('＋ 加入画布', async () => {
          addBtn.disabled = true
          addBtn.textContent = '添加中…'
          try {
            await api('/assets/to-canvas', { method: 'POST', body: JSON.stringify({ id: a.id }) })
            addBtn.textContent = '已添加 ✓'
          } catch (e) {
            addBtn.textContent = '重试'
            addBtn.disabled = false
            alertBox('添加失败：' + (e.message || String(e)))
          }
        }, 'btn-accent btn-add')
        acts.appendChild(addBtn)

        const renameBtn = dialogBtn('重命名', async () => {
          const form = await assetRenameBox(a)
          if (!form) return
          renameBtn.disabled = true
          renameBtn.textContent = '保存中…'
          try {
            await api('/assets/rename', {
              method: 'POST',
              body: JSON.stringify({ id: a.id, name: form.name }),
            })
            // 只改显示名：id 不变，重渲染库列表就能看到新名字（画布引用不受影响）
            await render()
          } catch (e) {
            renameBtn.textContent = '重命名'
            renameBtn.disabled = false
            alertBox('重命名失败：' + (e.message || String(e)))
          }
        }, 'btn-rename')
        acts.appendChild(renameBtn)

        const delBtn = dialogBtn('删除', async () => {
          const okToDelete = await confirmBox(
            '从资产库删除 ' + a.id + ' ？\n\n' +
            '· 库里的索引会被移除' + (kind === 'text' ? '（文本内容一并删除）' : '，文件同时清理') + '\n' +
            '· 已经取到画布上的卡片**不受影响**（它们各自持有副本）\n' +
            '· Agent 之后不能再引用这个资产 id'
          )
          if (!okToDelete) return
          delBtn.disabled = true
          delBtn.textContent = '删除中…'
          try {
            await api('/assets?id=' + encodeURIComponent(a.id), { method: 'DELETE' })
            await render()
          } catch (e) {
            delBtn.textContent = '重试'
            delBtn.disabled = false
            alertBox('删除失败：' + (e.message || String(e)))
          }
        }, 'btn-danger')
        acts.appendChild(delBtn)
        card.appendChild(acts)
        grid.appendChild(card)
      }
      body.appendChild(grid)
      foot.appendChild(dialogBtn('完成（刷新画布）', () => {
        dlg.close()
        load()
      }, 'btn-accent'))
    }

    await render()
  }

  /**
   * 入库表单：资产类型（下拉，按节点载体收窄）+ 显示名（文本；资产 id 自动生成）。取消返回 null。
   * node 决定可选类型：图片→角色/场景/风格锚点；视频→视频片段；文本/表格→文本。
   */
  function assetRegisterBox(node, defaultName) {
    const kind = NODE_ASSET_KIND[node && node.kind] || 'image'
    return new Promise((resolve) => {
      const host = ensureModalHost()
      host.innerHTML = ''
      host.className = 'svs-modal-host'
      const box = document.createElement('div')
      box.className = 'svs-modal lg'
      const label = (t) => { const l = document.createElement('div'); l.className = 'svs-field-label'; l.textContent = t; return l }

      box.appendChild(label('资产类型（该节点是' + (ASSET_KIND_HINT[kind] || kind) + '）'))
      const typeSel = document.createElement('select')
      typeSel.className = 'svs-field'
      for (const v of (ASSET_TYPES_FOR_KIND[kind] || ['character'])) {
        const o = document.createElement('option')
        o.value = v
        o.textContent = ASSET_TYPE_LABEL[v] || v
        typeSel.appendChild(o)
      }
      box.appendChild(typeSel)

      box.appendChild(label('显示名（支持中文 / 英文 / 拼音，如 小狐狸 / luna；资产 id 自动生成）'))
      const nameInput = document.createElement('input')
      nameInput.type = 'text'
      nameInput.value = String(defaultName || '')
      nameInput.className = 'svs-field'
      box.appendChild(nameInput)

      const hint = document.createElement('p')
      hint.className = 'svs-hint'
      hint.textContent = kind === 'text'
        ? '文本资产存正文（不存文件）；复用时可取回画布当参考，不能作 ref 参考图。'
        : kind === 'video'
          ? '视频资产拷入库；复用时可取回画布当素材，不能作 ref 参考图。'
          : kind === 'audio'
            ? '音频资产存声线参考样本；复用时可取回画布当 audio_ref（声线参考），不能作 ref 参考图。'
            : '图片资产可作 ref 参考图直接驱动生成。'
      box.appendChild(hint)

      const actions = document.createElement('div')
      actions.className = 'svs-modal-actions'
      const close = (val) => { host.remove(); resolve(val) }
      const no = document.createElement('button')
      no.className = 'btn'
      no.textContent = '取消'
      no.onclick = () => close(null)
      actions.appendChild(no)
      const yes = document.createElement('button')
      yes.className = 'btn btn-accent'
      yes.textContent = '入库'
      yes.onclick = () => {
        const name = nameInput.value.trim()
        if (!name) { nameInput.focus(); return }
        close({ type: typeSel.value, name })
      }
      actions.appendChild(yes)
      box.appendChild(actions)
      host.appendChild(box)
      nameInput.focus()
      nameInput.select()
    })
  }

  /**
   * 重命名资产：只改显示名（资产 id 与库文件不变，所有引用都不受影响）。
   * 取消返回 null；确认返回 { name }。
   */
  function assetRenameBox(asset) {
    return new Promise((resolve) => {
      const host = ensureModalHost()
      host.innerHTML = ''
      host.className = 'svs-modal-host'
      const box = document.createElement('div')
      box.className = 'svs-modal lg'
      const label = (t) => { const l = document.createElement('div'); l.className = 'svs-field-label'; l.textContent = t; return l }
      const hint = (t) => { const p = document.createElement('p'); p.className = 'svs-hint'; p.textContent = t; return p }

      const tail = String(asset.id || '').replace(/^char:/, 'character:').split(':').slice(1).join(':').split('/')
      const rawName = String(asset.displayName || asset.name || '').trim()
      const oldName = (rawName && !rawName.includes(':')) ? rawName : (tail[0] || '')

      box.appendChild(label('资产 id（永久不变，所有引用靠它）'))
      box.appendChild(hint(asset.id || ''))
      box.appendChild(label('显示名（支持中文 / 英文 / 拼音，如 小狐狸 / luna）'))
      const nameInput = document.createElement('input')
      nameInput.type = 'text'
      nameInput.value = oldName
      nameInput.className = 'svs-field'
      box.appendChild(nameInput)
      box.appendChild(hint('改名只改显示名，资产 id 不变：所有画布、文本节点与历史对话里的引用继续有效，不会断。同类型内显示名不能重复。'))

      const actions = document.createElement('div')
      actions.className = 'svs-modal-actions'
      const close = (val) => { host.remove(); resolve(val) }
      const no = document.createElement('button')
      no.className = 'btn'
      no.textContent = '取消'
      no.onclick = () => close(null)
      actions.appendChild(no)
      const yes = document.createElement('button')
      yes.className = 'btn btn-accent'
      yes.textContent = '保存'
      const submit = () => {
        const name = nameInput.value.trim()
        if (!name) { nameInput.focus(); return }
        close({ name })
      }
      yes.onclick = submit
      actions.appendChild(yes)
      box.appendChild(actions)
      host.appendChild(box)
      nameInput.focus()
      nameInput.select()
      nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit() })
    })
  }

  function paramsSummary(node) {
    if (!node.params || typeof node.params !== 'object') return ''
    const keys = ['model', 'tier', 'character', 'cardVariant', 'seed', 'width', 'height', 'length', 'steps', 'guidance']
    const parts = keys.filter((k) => node.params[k] !== undefined && node.params[k] !== null)
      .map((k) => k + '=' + node.params[k])
    // 逐镜自检门：镜头卡上直接显示自检状态（⏳ 待自检 / ✅ 通过 / ❌ 未过），
    // 与插件 pre-execute 门读同一份 params.selfCheck。
    const check = node.params.selfCheck
    if (check && typeof check === 'object') {
      const label = check.status === 'pass' ? '✅ 自检通过' : check.status === 'fail' ? '❌ 自检未过' : '⏳ 待自检'
      // 结构化 checks 里失败 / 待人工核的项直接显示在卡片上（与插件门读同一份 params.selfCheck）。
      const failed = check.checks && typeof check.checks === 'object'
        ? Object.entries(check.checks).filter(([, v]) => v === 'fail').map(([k]) => k)
        : []
      const suffix = failed.length ? `（${failed.join('/')}）` : ''
      parts.unshift(label + suffix)
    }
    return parts.join(' · ')
  }

  // ---- 画布卡片拖拽排序（仅「自定义顺序」可用）--------------------------------
  // 语义：把被拖的节点插到目标节点之前/之后（存储顺序 order 全量重排后提交）。
  // 筛选状态下也允许：按**全量顺序**计算插入位，只重排可见子集之间的关系，其它节点相对次序不变。
  let dragNodeId = null
  function attachCardDrag(card, node) {
    card.draggable = true
    card.addEventListener('dragstart', (e) => {
      dragNodeId = node.id
      card.classList.add('dragging')
      try {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('text/plain', node.id)
      } catch {}
    })
    card.addEventListener('dragend', () => {
      dragNodeId = null
      card.classList.remove('dragging')
      document.querySelectorAll('.node.drop-before,.node.drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'))
    })
    card.addEventListener('dragover', (e) => {
      if (!dragNodeId || dragNodeId === node.id) return
      e.preventDefault()
      try { e.dataTransfer.dropEffect = 'move' } catch {}
      const r = card.getBoundingClientRect()
      const after = e.clientY > r.top + r.height / 2
      card.classList.toggle('drop-before', !after)
      card.classList.toggle('drop-after', after)
    })
    card.addEventListener('dragleave', () => {
      card.classList.remove('drop-before', 'drop-after')
    })
    card.addEventListener('drop', (e) => {
      if (!dragNodeId || dragNodeId === node.id) return
      e.preventDefault()
      const r = card.getBoundingClientRect()
      const after = e.clientY > r.top + r.height / 2
      const moving = dragNodeId
      card.classList.remove('drop-before', 'drop-after')
      dropReorder(moving, node.id, after)
    })
  }

  /** 把 moving 插到 target 前/后（按全量 order 计算，再整表提交）。 */
  async function dropReorder(movingId, targetId, after) {
    if (!currentProject) return
    const all = [...(currentProject.nodes || [])].sort((a, b) => (a.order || 0) - (b.order || 0))
    const from = all.findIndex((n) => n.id === movingId)
    const to = all.findIndex((n) => n.id === targetId)
    if (from < 0 || to < 0 || movingId === targetId) return
    const [moved] = all.splice(from, 1)
    const ti = all.findIndex((n) => n.id === targetId)
    const insertAt = after ? ti + 1 : ti
    all.splice(insertAt, 0, moved)
    try {
      await api('/canvas/reorder', { method: 'POST', body: JSON.stringify({ nodeIds: all.map((n) => n.id) }) })
      await load()
    } catch (e) {
      alertBox('调整顺序失败：' + (e.message || String(e)))
    }
  }

  function nodeCard(node) {
    const card = document.createElement('div')
    card.className = 'node'
    card.dataset.nodeId = node.id
    // 拖拽排序：只在「自定义顺序 + 正序」下有意义（按时间/标题排序、或降序视图时拖拽与存储顺序冲突）
    if (sortKey === 'order') attachCardDrag(card, node)
    const lane = nodeLane(node)
    if (lane === 'discard') card.classList.add('deprecated')
    else if (lane === 'frames') card.classList.add('frame-node')

    const head = document.createElement('div')
    head.className = 'node-head'
    const kind = document.createElement('span')
    kind.className = 'node-kind'
    kind.textContent = node.kind || 'text'
    const title = document.createElement('div')
    title.className = 'node-title'
    title.textContent = node.title || '(无标题)'
    const status = document.createElement('span')
    status.className = 'status ' + (lane === 'discard' ? 'deprecated' : (node.status || 'ready'))
    status.textContent = lane === 'discard' ? '作废' : (node.status || 'ready')
    const id = document.createElement('span')
    id.className = 'node-id'
    id.textContent = (node.id || '').slice(0, 8)
    // 创建时间：让「排序到底对不对」一眼可查（时间排序时自上而下应当单调）
    const time = document.createElement('span')
    time.className = 'node-time'
    time.textContent = shortTime(node.createdAt)
    time.title = '创建时间 ' + fullTime(node.createdAt)
    head.appendChild(kind)
    head.appendChild(title)
    head.appendChild(status)
    head.appendChild(time)
    head.appendChild(id)
    card.appendChild(head)

    const body = document.createElement('div')
    body.className = 'node-body'

    if (node.media) {
      if (node.kind === 'video') {
        const v = document.createElement('video')
        v.className = 'media'
        v.controls = true
        v.src = mediaUrl(node.media)
        body.appendChild(v)
      } else if (node.kind === 'image') {
        const a = document.createElement('a')
        a.href = mediaUrl(node.media)
        a.target = '_blank'
        const img = document.createElement('img')
        img.className = 'media'
        img.src = mediaUrl(node.media)
        img.alt = node.title || ''
        a.appendChild(img)
        body.appendChild(a)
      } else if (node.kind === 'audio') {
        // 音频节点：原生播放器（与 <video> 共用 mediaUrl）；文件名/标题在卡片头部
        const a = document.createElement('audio')
        a.className = 'media'
        a.controls = true
        a.preload = 'metadata'
        a.src = mediaUrl(node.media)
        body.appendChild(a)
      } else {
        // 其它媒体 fallback：给下载链接
        const a = document.createElement('a')
        a.href = mediaUrl(node.media)
        a.target = '_blank'
        a.textContent = '下载媒体'
        body.appendChild(a)
      }
    }

    if (node.content) {
      const contentWrap = document.createElement('div')
      contentWrap.innerHTML = renderTextContent(node.content)
      body.appendChild(contentWrap)
    }

    if (node.error) {
      const err = document.createElement('div')
      err.className = 'error-line'
      err.textContent = '错误: ' + node.error
      body.appendChild(err)
    }

    const ps = paramsSummary(node)
    if (ps) {
      const p = document.createElement('div')
      p.className = 'params'
      p.textContent = ps
      body.appendChild(p)
    }

    card.appendChild(body)

    // actions
    const actions = document.createElement('div')
    actions.className = 'node-actions'

    if (node.params && node.params.configCard) {
      const cfgBtn = document.createElement('button')
      cfgBtn.className = 'btn btn-accent'
      cfgBtn.textContent = '⚙ 编辑配置'
      cfgBtn.title = '配置卡由系统维护：用配置面板修改（直接改文本会被拒绝）'
      cfgBtn.onclick = () => openConfigPanel()
      actions.appendChild(cfgBtn)
    } else if (node.kind === 'text' || node.kind === 'table') {
      const editBtn = document.createElement('button')
      editBtn.className = 'btn'
      editBtn.textContent = '编辑'
      editBtn.onclick = () => startEdit(node, card, body)
      actions.appendChild(editBtn)
    } else if (node.kind === 'image') {
      // image 节点「编辑」= 用本地上传图替换本卡（保留节点/标题/分组；原图留在磁盘）
      const editBtn = document.createElement('button')
      editBtn.className = 'btn'
      editBtn.textContent = '编辑'
      editBtn.title = '上传本地图片替换本卡图片（若已入库会解除绑定，替换后可重新「入库」）'
      editBtn.onclick = () => replaceImageByUpload(node)
      actions.appendChild(editBtn)
    }

    // 音频保留下载入口（播放器之外再给一个明确的文件下载）
    if (node.kind === 'audio' && node.media) {
      const ext = (String(node.media).match(/\.[a-z0-9]{1,6}$/i) || [''])[0]
      const dl = document.createElement('a')
      dl.className = 'btn'
      dl.href = mediaUrl(node.media)
      dl.setAttribute('download', (node.title || 'audio') + ext)
      dl.title = '下载音频文件'
      dl.textContent = '下载'
      actions.appendChild(dl)
    }

    const redoBtn = document.createElement('button')
    redoBtn.className = 'btn'
    redoBtn.textContent = '重做'
    redoBtn.onclick = () => askAi('重做画布节点 ' + (node.id || '') + '（' + (node.title || node.kind) + '）：请按画布当前参数重新生成/重写该节点。')
    actions.appendChild(redoBtn)

    // 入库：图片（角色/场景/风格锚点）、视频（片段）、音频（声线参考）、文本/表格（镜头表/分镜/提示词）都可登记。
    // 载体由节点 kind 决定，可选类型随之收窄——避免出现「视频被登记成角色卡」这种语义错位的
    // 记录（agent 拿到它当 ref 图会直接失败）。
    const nodeAssetKind = NODE_ASSET_KIND[node.kind]
    if (nodeAssetKind) {
      const regBtn = document.createElement('button')
      regBtn.className = 'btn'
      if (node.params && node.params.assetId) {
        regBtn.textContent = '已入库'
        regBtn.title = node.params.assetId
        regBtn.disabled = true
      } else {
        regBtn.textContent = '入库'
        regBtn.title = '登记为跨会话资产（' + ASSET_KIND_HINT[nodeAssetKind] + '）'
        regBtn.onclick = () => registerAssetToLibrary(node)
      }
      actions.appendChild(regBtn)
    }

    // 作废 / 还原：把用户否定的、被替换的旧版移出主线预览（可随时还原）；抽帧中间产物不用此按钮
    if (!isFrameNode(node)) {
      const depBtn = document.createElement('button')
      depBtn.className = 'btn'
      const isDep = nodeLane(node) === 'discard'
      depBtn.textContent = isDep ? '还原' : '作废'
      depBtn.title = isDep ? '恢复到主线分组（作废标记会清除）' : '移出主线预览（作废/否定，可随时还原）'
      depBtn.onclick = async () => {
        depBtn.disabled = true
        try {
          await toggleDeprecated(node.id, !isDep)
        } catch (e) {
          alertBox('操作失败：' + (e.message || String(e)))
        }
        await load()
      }
      actions.appendChild(depBtn)
    }

    // 分组是自由字符串：用输入框 + datalist 候选（候选来自本项目已出现的分组），允许任意新分组名
    const groupInput = document.createElement('input')
    groupInput.type = 'text'
    groupInput.className = 'group-input'
    groupInput.title = '分组（可直接输入新分组名）'
    groupInput.setAttribute('list', 'dsh-svs-groups')
    groupInput.value = node.group || DEFAULT_GROUP
    groupInput.onchange = () => {
      const v = groupInput.value.trim() || DEFAULT_GROUP
      groupInput.value = v
      if (v !== (node.group || DEFAULT_GROUP)) updateNode(node.id, { group: v })
    }
    actions.appendChild(groupInput)

    const up = document.createElement('button')
    up.className = 'btn'
    up.textContent = '↑'
    up.title = '上移'
    up.onclick = () => moveNode(node.id, -1)
    actions.appendChild(up)
    const down = document.createElement('button')
    down.className = 'btn'
    down.textContent = '↓'
    down.title = '下移'
    down.onclick = () => moveNode(node.id, 1)
    actions.appendChild(down)

    const del = document.createElement('button')
    del.className = 'btn'
    del.textContent = '删除'
    del.onclick = async () => {
      if (!(await confirmBox('删除节点 ' + (node.title || node.id) + '？'))) return
      del.disabled = true
      try {
        await api('/canvas/node?id=' + encodeURIComponent(node.id), { method: 'DELETE' })
      } catch (e) {
        alertBox('删除失败：' + (e.message || String(e)))
      } finally {
        del.disabled = false
      }
      await load()
    }
    actions.appendChild(del)

    card.appendChild(actions)
    return card
  }

  function startEdit(node, card, body) {
    const ta = document.createElement('textarea')
    ta.className = 'edit'
    ta.value = node.content || ''
    body.innerHTML = ''
    body.appendChild(ta)
    ta.focus()

    const save = async () => {
      const content = ta.value
      await updateNode(node.id, { content })
      await load()
    }
    ta.addEventListener('blur', save)
    ta.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); save() }
      if (e.key === 'Escape') { load() }
    })
  }

  async function updateNode(id, patch) {
    const body = { id, ...patch }
    await api('/canvas/node', { method: 'POST', body: JSON.stringify(body) })
  }

  async function registerAssetToLibrary(node) {
    const form = await assetRegisterBox(node, slugify(node.title || ''))
    if (!form) return
    try {
      const d = await api('/assets', { method: 'POST', body: JSON.stringify({ nodeId: node.id, type: form.type, name: form.name }) })
      if (d && d.ok) {
        await updateNode(node.id, { params: { ...(node.params || {}), assetId: d.id } })
        alertBox('已入库: ' + d.id)
        await load()
      } else {
        alertBox('入库失败: ' + ((d && d.error) || ''))
      }
    } catch (e) {
      alertBox('入库失败: ' + (e.message || String(e)))
    }
  }

  async function moveNode(id, delta) {
    const project = await api('/canvas')
    const nodes = [...project.nodes].sort((a, b) => (a.order || 0) - (b.order || 0))
    const idx = nodes.findIndex((n) => n.id === id)
    if (idx < 0) return
    const target = idx + delta
    if (target < 0 || target >= nodes.length) return
    ;[nodes[idx], nodes[target]] = [nodes[target], nodes[idx]]
    await api('/canvas/reorder', { method: 'POST', body: JSON.stringify({ nodeIds: nodes.map((n) => n.id) }) })
    await load()
  }

  function render(project) {
    el.canvas.innerHTML = ''
    const nodes = [...(project.nodes || [])].sort((a, b) => (a.order || 0) - (b.order || 0))

    // 分区：主线（确认/待确认的现行资产）优先；抽帧与作废各自收纳到页尾折叠区
    const main = []
    const frames = []
    const discards = []
    for (const n of nodes) {
      const lane = nodeLane(n)
      if (lane === 'frames') frames.push(n)
      else if (lane === 'discard') discards.push(n)
      else main.push(n)
    }

    const projectTitle = (project.settings && project.settings.title) ? String(project.settings.title) : ('会话 ' + String(sessionId || '').slice(0, 8))
    el.meta.textContent = projectTitle + ' ｜ 画幅 ' + (project.settings?.aspectRatio || '16:9')
      + (project.settings?.duration ? ' · 时长 ' + project.settings.duration : '')
      + ' · 音频 ' + (project.settings?.audioMode || 'silent')
      + ' · 档位 ' + (project.settings?.mode || 'quality')
      + ' · 片型 ' + (project.settings?.flow || 'free')
      + (project.settings?.configured ? ' · rev ' + (project.settings?.rev || 0) : ' · 未配置')
      + (project.settings?.characterCardVariant ? ' · 角色卡 ' + (project.settings.characterCardVariant === 'three' ? '三视图' : '单视图') : '')
      + ' · 审查 ' + (project.settings?.reviewMode === 'batch' ? '批量' : '逐镜')
      + ' · 自检 ' + (project.settings?.shotGate === 'off' ? '关闭' : project.settings?.shotGate === 'frames' ? '抽帧' : '开启')
      + ' · 节点 ' + nodes.length
      + (groupFilter ? ' · 筛选 ' + groupTitle(groupFilter) : '')
      + (sortKey === 'order' ? ' · 排序 自定义'
        : sortKey.startsWith('created') ? ' · 排序 时间' + (sortKey.endsWith('-desc') ? '↓' : '↑')
        : ' · 排序 标题' + (sortKey.endsWith('-desc') ? ' Z→A' : ' A→Z'))
      + (layout === 'flat' ? ' · 视图 平铺' : '')
      + (nodes.length ? '（主线 ' + main.length + (frames.length ? ' · 抽帧 ' + frames.length : '') + (discards.length ? ' · 作废 ' + discards.length : '') + '）' : '')

    if (nodes.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'empty'
      empty.innerHTML =
        '<h2>画布为空</h2>' +
        '<p>在对话里让 Agent 走生产流程（由流程 skill 定义），各步骤产物会落到这里；也可以先把自己的素材放上画布：</p>' +
        '<p class="empty-actions">' +
        '<button class="btn btn-accent" id="empty-upload" type="button">＋ 上传素材</button>' +
        '<button class="btn" id="empty-library" type="button">📚 从资产库添加</button>' +
        '</p>' +
        '<p>快速开始：<code>把「一只想当宇航员的小狐狸」做成 30 秒静音 3D 动画短片</code></p>'
      const eu = empty.querySelector('#empty-upload')
      if (eu) eu.onclick = () => chooseFilesAndUpload()
      const elb = empty.querySelector('#empty-library')
      if (elb) elb.onclick = () => openAssetLibrary()
      el.canvas.appendChild(empty)
      latestMainNodeId = null
      lastMainIds = new Set()
      syncLocateButton()
      syncJump()
      return
    }

    // 主线分组展示顺序：settings.groupOrder 声明的在前，未声明的按首次出现顺序排在其后
    const declared = (project.settings?.groupOrder || []).filter((g) => typeof g === 'string' && g.trim())
    const groups = new Map()
    for (const g of declared) groups.set(g, [])
    for (const n of main) {
      const g = n.group || DEFAULT_GROUP
      if (!groups.has(g)) groups.set(g, [])
      groups.get(g).push(n)
    }
    knownGroups = [...groups.keys()]
    // 筛选下拉只列「当前真有节点」的分组：某组最后一张卡被删掉后，分组自然从筛选里消失
    const groupsWithNodes = [...groups.entries()].filter(([, ns]) => ns.length > 0).map(([g]) => g)
    renderGroupDatalist()
    renderGroupFilter(groupsWithNodes)

    // 分组筛选：选中某个分组时只渲染它（抽帧/作废收纳区不受影响，仍在页尾）
    const visibleGroups = groupFilter ? [...groups.entries()].filter(([g]) => g === groupFilter) : [...groups.entries()]
    if (groupFilter && visibleGroups.length === 0) {
      // 记忆的分组已不存在（改名/删除）→ 自动回到「全部分组」
      groupFilter = ''
      saveView()
      renderGroupFilter()
    }
    const sortWithin = (list) => {
      if (sortKey === 'order') return [...list] // 自定义顺序：保持 order 字段（拖拽/上下移动改它）
      const out = [...list]
      // 统一以「升序」为基础：时间 = 旧→新，标题 = A→Z；再对 -desc 反一次。
      // （旧实现里时间用降序做基底、标题用升序做基底，却都只在 -asc 时反转，
      //   导致标题两档方向互换：选 A→Z 实际得到 Z→A。）
      if (sortKey.startsWith('created')) {
        out.sort((a, b) => createdKey(a) - createdKey(b))
      } else {
        out.sort((a, b) => String(a.title || a.id).localeCompare(String(b.title || b.id), 'zh-Hans-CN'))
      }
      if (sortKey.endsWith('-desc')) out.reverse()
      return out
    }

    // 作用域 → 组 两级渲染：同一作用域（资产 / 系列 / E01 / EP / 其他）先聚成一个折叠区
    const scopeBuckets = new Map()
    for (const [group, groupNodes] of visibleGroups) {
      if (!groupNodes.length) continue
      const sc = scopeOf(group)
      if (!scopeBuckets.has(sc)) scopeBuckets.set(sc, [])
      scopeBuckets.get(sc).push([group, groupNodes])
    }

    // 时间/标题排序时，**组与作用域也跟着重排**：按各自「排好后第一张卡」的键比较。
    // （之前只排组内卡片，遇到单节点组就完全看不出变化，用户视角就是「切了没反应」。）
    if (sortKey !== 'order') {
      const desc = sortKey.endsWith('-desc')
      const repKey = (list) => {
        if (!list || !list.length) return desc ? -Infinity : Infinity
        const first = sortWithin(list)[0]
        if (sortKey.startsWith('created')) return createdKey(first)
        return String(first.title || first.id)
      }
      const cmpRep = (a, b) => {
        const ka = repKey(a)
        const kb = repKey(b)
        if (typeof ka === 'number' && typeof kb === 'number') return desc ? kb - ka : ka - kb
        const r = String(ka).localeCompare(String(kb), 'zh-Hans-CN')
        return desc ? -r : r
      }
      // 作用域内：组按代表键排
      for (const [, entries] of scopeBuckets) {
        entries.sort((a, b) => cmpRep(a[1], b[1]))
      }
      // 作用域之间：按该作用域的代表键排
      const scopeFlat = [...scopeBuckets.entries()]
      scopeFlat.sort((a, b) => {
        const fa = a[1][0] ? a[1][0][1] : []
        const fb = b[1][0] ? b[1][0][1] : []
        return cmpRep(fa, fb)
      })
      scopeBuckets.clear()
      for (const [sc, entries] of scopeFlat) scopeBuckets.set(sc, entries)
    }

    if (layout === 'flat') {
      // 平铺视图：不分作用域/分组，全部卡片按排序键排成一条序列。
      // 分组视图里「段内按排序键、段间按各组代表卡」——跨段的全局顺序必然被打断，
      // 用户视角就是「选了排序却没完全按排序排」。平铺就是把这条序列还给排序键本身。
      const all = visibleGroups.flatMap(([, ns]) => ns)
      const ordered = sortWithin(all)
      const sec = document.createElement('section')
      sec.className = 'scope'
      const sh = document.createElement('h2')
      sh.className = 'scope-title'
      sh.textContent = '全部 · ' + ordered.length + '（平铺）'
      sec.appendChild(sh)
      const wrap = document.createElement('div')
      wrap.className = 'group'
      for (const n of ordered) {
        const card = nodeCard(n)
        // 平铺里没有分组标题，卡片上补一个组名徽标，避免丢上下文
        const badge = document.createElement('span')
        badge.className = 'node-group'
        badge.textContent = groupLeaf(n.group || 'ungrouped')
        const head = card.querySelector('.node-head')
        ;(head || card).appendChild(badge)
        wrap.appendChild(card)
      }
      sec.appendChild(wrap)
      el.canvas.appendChild(sec)
    } else {
      for (const [sc, entries] of scopeBuckets) {
        const scopeSection = document.createElement('section')
        scopeSection.className = 'scope'
        const sh = document.createElement('h2')
        sh.className = 'scope-title'
        const total = entries.reduce((n, [, list]) => n + list.length, 0)
        sh.textContent = sc + ' · ' + total
        scopeSection.appendChild(sh)
        for (const [group, groupNodes] of entries) {
          const section = document.createElement('section')
          section.className = 'group'
          const h = document.createElement('h3')
          h.className = 'group-title'
          h.textContent = groupTitle(groupLeaf(group)) + ' · ' + groupNodes.length
          section.appendChild(h)
          for (const n of sortWithin(groupNodes)) section.appendChild(nodeCard(n))
          scopeSection.appendChild(section)
        }
        el.canvas.appendChild(scopeSection)
      }
    }

    // 页尾收纳区：作废/否定（可还原）与抽帧/检查帧（中间产物），默认折叠，不打断主线预览
    if (discards.length) el.canvas.appendChild(laneSection('discard', discards))
    if (frames.length) el.canvas.appendChild(laneSection('frames', frames))

    // 最新主线节点 = 主线里 createdAt / order 最大者（点画布空白或「最新主线」定位到它）
    // 有分组筛选时只在**筛选范围内**取：筛选就是当前上下文，定位不该把用户带出这个分组
    // （全局最新在别的组时，要不要过去由用户自己改筛选决定）。
    const latestPool = groupFilter ? main.filter((n) => (n.group || 'ungrouped') === groupFilter) : main
    let latestMain = null
    for (const n of latestPool) {
      if (!latestMain || createdKey(n) >= createdKey(latestMain)) latestMain = n
    }
    latestMainNodeId = latestMain ? latestMain.id : null
    lastMainIds = new Set(main.map((n) => n.id)) // 跟随模式轮询用：比对主线节点集合，发现新增才刷新
    syncLocateButton()
    syncJump()
  }

  /** 页尾折叠收纳区（作废 / 抽帧各一个）。 */
  function laneSection(lane, list) {
    const det = document.createElement('details')
    det.className = 'lane lane-' + lane
    const sum = document.createElement('summary')
    const isDiscard = lane === 'discard'
    const icon = isDiscard ? '♻️' : '🎞'
    const label = isDiscard ? '作废 / 否定（可还原）' : '抽帧 / 检查帧（中间产物）'
    sum.title = isDiscard
      ? '被替换的旧版 / 用户否定的资产，折叠保存历史，点卡片「还原」可回到主线'
      : '末帧串联、转场首末帧、AI 自检检查帧等抽帧产物，默认折叠不影响主线预览，确认无用后可删除'
    sum.innerHTML = '<span class="lane-icon">' + icon + '</span><span class="lane-label">' + label + '</span><span class="lane-count">' + list.length + '</span>'
    det.appendChild(sum)
    const body = document.createElement('div')
    body.className = 'lane-body'
    for (const n of list) body.appendChild(nodeCard(n))
    det.appendChild(body)
    return det
  }

  async function toggleDeprecated(id, deprecated) {
    const project = await api('/canvas')
    const n = project.nodes.find((x) => x.id === id)
    if (!n) return
    const params = { ...(n.params || {}) }
    if (deprecated) params.deprecated = true
    else delete params.deprecated
    await updateNode(id, { params })
  }

  /** 悬浮 top/bottom 按钮：在顶端显示 BOTTOM（到达底部），离开顶端显示 TOP（返回顶端）。 */
  function syncJump() {
    const c = el.canvas
    const canScroll = c.scrollHeight > c.clientHeight + 4
    if (!canScroll) {
      el.jump.classList.remove('show')
      return
    }
    el.jump.classList.add('show')
    const atTop = c.scrollTop <= 24
    if (atTop) {
      el.jump.textContent = '↓ BOTTOM'
      el.jump.title = '到达底部'
    } else {
      el.jump.textContent = '↑ TOP'
      el.jump.title = '返回顶端'
    }
  }

  function syncLocateButton() {
    if (el.locate) el.locate.disabled = !latestMainNodeId
  }

  /** 平滑滚动到指定节点并在卡片上闪一下。 */
  // 定位会因图片懒加载而偏移（图未加载时卡片更矮，算出的滚动目标偏上）：
  // 先粗定位，再在布局稳定后多次校正；每次定位先取消上一轮定时器，避免互相打架。
  let pendingLocateId = null
  let lastProgrammaticScrollAt = 0
  let locateTimers = []

  function cancelLocate() {
    for (const t of locateTimers) clearTimeout(t)
    locateTimers = []
  }

  function alignNode(nodeId, smooth) {
    const card = el.canvas.querySelector('.node[data-node-id="' + nodeId + '"]')
    if (!card) return false
    const c = el.canvas
    const rect = card.getBoundingClientRect()
    const top = rect.top - c.getBoundingClientRect().top + c.scrollTop
    const target = Math.max(0, top - (c.clientHeight - rect.height) / 2)
    lastProgrammaticScrollAt = Date.now()
    c.scrollTo({ top: target, behavior: smooth ? 'smooth' : 'auto' })
    return true
  }

  function flashNode(nodeId) {
    const card = el.canvas.querySelector('.node[data-node-id="' + nodeId + '"]')
    if (!card) return
    card.classList.remove('flash')
    void card.offsetWidth
    card.classList.add('flash')
  }

  function locateNode(nodeId, opts = {}) {
    if (!nodeId) return false
    cancelLocate()
    if (alignNode(nodeId, opts.smooth !== false)) {
      flashNode(nodeId)
    } else if (groupFilter && opts.allowSwitch) {
      // 目标卡片被「分组筛选」过滤掉了（不在 DOM 里）→ 切到它所在的分组再定位。
      // 只有显式传 allowSwitch 的调用方才走这条路（默认不切：筛选是用户的上下文，
      // 「📍最新主线 / 跟随最新」已经在筛选范围内取最新，不需要也不应该把用户带出去）。
      const node = currentProject && (currentProject.nodes || []).find((n) => n.id === nodeId)
      const targetGroup = node && node.group ? String(node.group) : ''
      if (!targetGroup || targetGroup === groupFilter) return false
      groupFilter = targetGroup
      saveView()
      if (el.groupFilter) el.groupFilter.value = groupFilter
      if (currentProject) render(currentProject)
      if (!alignNode(nodeId, false)) return false
      flashNode(nodeId)
    } else {
      return false
    }
    pendingLocateId = nodeId
    // 图片陆续加载完成会改变高度 → 多档延时校正（再次定位会先取消这些定时器）
    for (const ms of [120, 350, 800, 1500]) {
      locateTimers.push(setTimeout(() => {
        if (pendingLocateId !== nodeId) return
        if (!document.querySelector('.node[data-node-id="' + nodeId + '"]')) { pendingLocateId = null; return }
        alignNode(nodeId, false)
      }, ms))
    }
    return true
  }

  /** 定位到最新主线节点（手动：空白点击 / 📍 按钮 / 跟随模式共用）。 */
  async function locateLatest() {
    // 先拉一次最新快照再定位：latestMainNodeId 是上次渲染时记下的，
    // Agent 刚加的卡片还没渲染进来（未勾「跟随最新」时不轮询），
    // 直接跳就会跳到「上一次的最新」——观感就是「点了没到最新」。
    try {
      const project = await api('/canvas')
      currentProject = project
      render(project)
    } catch { /* 拉不到就用现有视图定位，不阻断 */ }
    if (latestMainNodeId) locateNode(latestMainNodeId)
  }

  // ---- 跟随最新模式（checkbox）----
  // 勾选后：立即定位到最新主线；之后每次「切回画布 tab」都定位到当前最新主线；
  // 停留在画布期间每 2.5s 轮询一次，发现新增主线节点就自动滚动跟随。
  // 未勾选 = 纯手动（点空白 / 📍 才定位）。状态按 sessionId 记在 localStorage，会话内跨 tab 切换 / 刷新保持。
  function initAutoFollow() {
    if (followInited) return
    followInited = true

    if (sessionId) {
      try { followEnabled = localStorage.getItem(FOLLOW_KEY) === '1' } catch { followEnabled = false }
    }
    if (el.autofollow) {
      el.autofollow.checked = followEnabled
      el.autofollow.addEventListener('change', () => {
        followEnabled = el.autofollow.checked
        try { localStorage.setItem(FOLLOW_KEY, followEnabled ? '1' : '0') } catch {}
        syncFollowUi()
        if (followEnabled) {
          scheduleLocate() // 勾选当下立即定位
          startFollowTimer()
        } else {
          stopFollowTimer()
        }
      })
    }
    syncFollowUi()

    // 切回画布 tab（iframe 由隐藏变可见 / 重挂载可见）→ 跟随模式下定位到最新主线
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (followEnabled) {
          scheduleLocate()
          startFollowTimer()
        }
      } else {
        stopFollowTimer()
      }
    })
    if (document.visibilityState === 'visible' && followEnabled) {
      scheduleLocate()
      startFollowTimer()
    }
  }

  function syncFollowUi() {
    if (el.followToggle) el.followToggle.classList.toggle('on', followEnabled)
  }

  function scheduleLocate() {
    setTimeout(() => locateLatest(), 150)
  }

  function startFollowTimer() {
    if (followTimer) return
    followTimer = setInterval(pollFollow, 2500)
  }

  function stopFollowTimer() {
    if (followTimer) {
      clearInterval(followTimer)
      followTimer = null
    }
  }

  /** 用户正在编辑/弹窗时跳过轮询，避免打断输入。 */
  const TEXT_INPUT_TYPES = new Set(['text', 'search', 'number', 'email', 'tel', 'url', 'password', 'date', 'time', 'datetime-local', 'month', 'week'])
  function isBusyEditing() {
    const ae = document.activeElement
    const tag = ae && ae.tagName
    // 只有「正在输入文字」才算忙。旧实现把 checkbox/radio/button 也算忙 ——
    // 点完「跟随最新」勾选框后焦点留在 input 上，轮询从此每轮都被跳过，
    // 表现就是「勾了跟随最新，新卡片出来也不跳」。
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true
    if (tag === 'INPUT' && TEXT_INPUT_TYPES.has(String(ae.type || 'text').toLowerCase())) return true
    const modalHost = document.getElementById('dsh-svs-modal')
    if (modalHost && modalHost.childElementCount) return true
    return !!document.querySelector('textarea.edit')
  }

  /** 轮询：Agent 对话期间新增了主线节点 → 重渲染（保留已展开的收纳区）并滚动到新节点。 */
  async function pollFollow() {
    if (!followEnabled || document.visibilityState !== 'visible' || isBusyEditing()) return
    try {
      const project = await api('/canvas')
      const mains = (project.nodes || []).filter((n) => nodeLane(n) === 'main')
      // 跟随也只跟「当前分组筛选」范围内的新卡片：筛选是上下文，
      // 别的组出了新卡不该把你从当前分组拽走（想看那个组就自己改筛选）。
      const scoped = groupFilter ? mains.filter((n) => (n.group || 'ungrouped') === groupFilter) : mains
      const fresh = scoped.filter((n) => !lastMainIds.has(n.id))
      if (fresh.length === 0) return
      const target = [...fresh].sort((a, b) => (Number(b.order) || b.createdAt || 0) - (Number(a.order) || a.createdAt || 0))[0]
      const openLanes = [...el.canvas.querySelectorAll('details.lane[open]')]
        .map((d) => [...d.classList].find((c) => c.startsWith('lane-')))
        .filter(Boolean)
      currentProject = project
      render(project)
      for (const name of openLanes) {
        const d = el.canvas.querySelector('details.' + name)
        if (d) d.open = true
      }
      locateNode(target.id)
    } catch { /* 单轮轮询失败静默，下轮重试 */ }
  }

  async function load() {
    el.refresh.disabled = true
    try {
      const project = await api('/canvas')
      currentProject = project
      render(project)
      initAutoFollow()
    } catch (err) {
      el.canvas.innerHTML = '<div class="empty"><h2>加载失败</h2><p class="error-line">' + escapeHtml(err.message || String(err)) + '</p></div>'
    } finally {
      el.refresh.disabled = false
    }
  }

  el.refresh.addEventListener('click', load)
  if (el.config) el.config.addEventListener('click', openConfigPanel)

  // 分组筛选 / 组内排序：改完立即重渲染（不发请求）
  if (el.groupFilter) {
    el.groupFilter.value = groupFilter
    el.groupFilter.addEventListener('change', () => {
      groupFilter = el.groupFilter.value || ''
      saveView()
      rerenderOrReload()
    })
  }
  if (el.sortBy) {
    el.sortBy.value = sortKey
    el.sortBy.addEventListener('change', () => {
      sortKey = SORT_KEYS.includes(el.sortBy.value) ? el.sortBy.value : 'order'
      saveView()
      rerenderOrReload()
    })
  }
  if (el.layout) {
    el.layout.value = layout
    el.layout.addEventListener('change', () => {
      layout = LAYOUTS.includes(el.layout.value) ? el.layout.value : 'group'
      saveView()
      rerenderOrReload()
    })
  }

  // 手动添加资产：顶栏按钮（空画布空态的 CTA 在 render 里单独绑定）。
  // 按钮文案在 index.html 里是「上传图片」；这里以 JS 统一改成「上传素材」，避免文案和 accept（图片 + 音频）不一致。
  if (el.addUpload) {
    el.addUpload.textContent = '＋ 上传素材'
    el.addUpload.title = '从本机选择图片（png/jpg/webp/gif）、音频（wav/mp3/m4a/aac/flac/ogg）或视频（mp4/mov/webm，单个 ≤24MB，可多选），直接成为画布上的素材卡'
    el.addUpload.addEventListener('click', () => chooseFilesAndUpload())
  }
  if (el.addAssets) el.addAssets.addEventListener('click', () => openAssetLibrary())
  if (el.garmentLib) el.garmentLib.addEventListener('click', () => openGarmentLibrary())
  if (el.projects) el.projects.addEventListener('click', () => openProjects())
  if (el.renameProject) el.renameProject.addEventListener('click', async () => {
    const cur = (currentProject && currentProject.settings && currentProject.settings.title) || ''
    const v = window.prompt('画布项目名（只影响插件内顶栏与项目总览；DSH 会话名请在左侧会话列表改）', cur)
    if (v === null) return
    try {
      await api('/projects/title', { method: 'POST', body: JSON.stringify({ title: String(v).trim() }) })
      await load()
    } catch (e) {
      alertBox('改名失败：' + (e.message || String(e)))
    }
  })

  // 点击画布空白处 → 定位到最新主线节点（点卡片/按钮等交互元素不触发）
  el.canvas.addEventListener('click', (e) => {
    if (e.target === el.canvas && latestMainNodeId) locateLatest()
  })
  if (el.locate) el.locate.addEventListener('click', () => locateLatest())
  if (el.jump) {
    el.jump.addEventListener('click', () => {
      const c = el.canvas
      const atTop = c.scrollTop <= 24
      c.scrollTo({ top: atTop ? c.scrollHeight : 0, behavior: 'smooth' })
    })
  }
  el.canvas.addEventListener('scroll', syncJump, { passive: true })

  // 定位校正配套：图片加载完成 → 立刻重对齐；用户自己滚动（非程序滚动）→ 停止校正
  el.canvas.addEventListener('load', (e) => {
    const t = e.target
    if (!pendingLocateId || !t || t.tagName !== 'IMG') return
    requestAnimationFrame(() => { if (pendingLocateId) alignNode(pendingLocateId, false) })
  }, true)
  el.canvas.addEventListener('scroll', () => {
    // 用户自己滚走（非程序滚动）→ 取消待校正，避免被拽回
    if (pendingLocateId && Date.now() - lastProgrammaticScrollAt > 500) {
      pendingLocateId = null
      cancelLocate()
    }
  }, { passive: true })
  window.addEventListener('resize', syncJump)

  // 预取标准组名字典（用于分组输入补全）；失败不影响画布
  if (sessionId) loadGroupDict()

  if (!sessionId) {
    el.canvas.innerHTML = '<div class="empty"><h2>缺少会话</h2><p>请从工作区打开本会话后重试。</p></div>'
    syncLocateButton()
    syncJump()
  } else {
    load()
  }
})()
