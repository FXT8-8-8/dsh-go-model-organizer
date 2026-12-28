// local-model-organizer: 从引擎读取当前主机所有模型，按五大类分组、
// 保持 dsh-go 原始顺序，支持按渠道筛选、实时增删。
// 模型编辑模式：可多选、可全选、批量删除（带确认）。
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
// 必须与 package.json / cordis.patch.yml 里的 name 一致，否则插件在两个列表里显示成两个名字
export const name = 'dsh-go-model-organizer'

// 渠道启用 / 禁用状态：只影响 App「选择模型」弹窗里显示哪些渠道，
// 不改配置、不删模型，随时可勾回来。写在插件自己的 data 目录，引擎重置保留。
const DISABLED_FILE = (() => {
  try { return fileURLToPath(new URL('../data/disabled-providers.json', import.meta.url)) } catch { return '' }
})()
const DISABLED_DIR = (() => {
  try { return fileURLToPath(new URL('../data/', import.meta.url)) } catch { return '' }
})()

// 五大分类。判定顺序：专用 > 生成 > 多模态 > 智能体 > 对话（兜底）。
const CATEGORIES = [
  { key: 'chat',        label: { zh: '对话语言模型', en: 'Chat / language' } },
  { key: 'multimodal',  label: { zh: '多模态模型',   en: 'Multimodal' } },
  { key: 'generative',  label: { zh: '生成模型',     en: 'Generative' } },
  { key: 'special',     label: { zh: '专用模型',     en: 'Specialized' } },
  { key: 'agent',       label: { zh: '智能体模型',   en: 'Agentic' } },
]

// 面板数据的体积预算。桥接协议（native-plugins-protocol §7）对一帧 data 限 32768 字节、
// 单个 patch 限 16384 字节、一次最多 4 个 effect。模型总数一多（约 200 条以上）整表就超限，
// 桥会整块拒收 —— 表现就是「点筛选 / 点勾选毫无反应」，而且只在模型多的机器上复现。
// 所以渲染按字节预算截断，patch 按顶层字段拆分，绝不把超限的帧丢给桥。
const DATA_BUDGET = 30000        // 一帧 data 的目标上限（协议 32768，留余量给标题与错误区）
const PATCH_BUDGET = 15000       // 单个 patch 的目标上限（协议 16384）
const PATCH_MAX = 4              // 一次响应允许的 effect 数上限

// 专用：翻译 / 向量 / 重排 / 语音识别与合成 / OCR
const SPECIAL_RE = /(embed|vector|rerank|re-rank|ocr|asr|stt|tts|translate|translation|whisper|speech)/i
// 生成：文生图 / 文生视频 / 文生音乐
const GEN_RE = /(flux|stable-?diffusion|sdxl|sd3|dall-?e|sora|kling|runway|veo|wan|hunyuan|midjourney|suno|udio|image|video|music|draw)/i
// 多模态（名称标记，静态判断补充）：视觉语言 / 全模态
const MULTIMODAL_RE = /(vision|visual|multimodal|omni|\bvl\b|vl[-_])/i
// 智能体：工具调用 / 界面操作
const AGENT_RE = /(agent|function-?call|tool-?use|computer-?use|gui-?agent|act-?)/i

// 模型厂家识别：按 id/name 前缀归类，用于把同一家的模型聚在一起显示
// 注意顺序：更具体的厂商放前面，避免被通用规则误判
const FAMILY_RULES = [
  [/deepseek/i, 'deepseek'],
  [/qwen|qwq|tongyi|通义/i, 'qwen'],
  [/glm|chatglm|zhipu|智谱/i, 'glm'],
  [/kimi|moonshot/i, 'kimi'],
  [/minimax|abab/i, 'minimax'],
  [/doubao|bytedance|豆包|火山/i, 'doubao'],
  [/step[-_ ]?\d|stepfun|阶跃/i, 'stepfun'],
  [/mimo|xiaomi|小米/i, 'xiaomi'],
  [/hunyuan|混元/i, 'hunyuan'],
  [/gpt|openai|o[134](-|$)/i, 'openai'],
  [/claude|anthropic/i, 'claude'],
  [/gemini|google|palm/i, 'gemini'],
  [/grok|xai/i, 'grok'],
  [/llama|meta/i, 'llama'],
  [/mistral|mixtral/i, 'mistral'],
  [/bailu|白鹿|yuyu/i, 'bailu'],
  [/intern|上海ai/i, 'intern'],
  [/nex[-_ ]?agi|nex[-_ ]?n/i, 'nex'],
  [/sensenova|商汤/i, 'sensenova'],
  [/flux|stable-?diffusion|sdxl|sd3/i, 'sd'],
  [/wan|hunyuanvideo/i, 'wan'],
  [/suno|udio/i, 'suno'],
  [/whisper|asr|stt/i, 'asr'],
  [/tts|speech/i, 'tts'],
  [/embed|vector/i, 'embed'],
  [/rerank|re-rank/i, 'rerank'],
]

function modelFamily(row) {
  const hay = `${row.model ?? ''} ${row.title ?? ''}`
  for (const [re, fam] of FAMILY_RULES) if (re.test(hay)) return fam
  // 没识别出来的：用模型 id 的第一段（如 vendor/model 的 vendor）兜底，否则单独一组
  const id = String(row.model ?? '')
  const head = id.includes('/') ? id.split('/')[0] : ''
  return head ? `other:${head.toLowerCase()}` : `other:${id.toLowerCase()}`
}

// 自然排序 key：把名字里的数字当数值比较，使 5.2 < 5.3 < 5.3-flash < 5.10
// 返回可用于 localeCompare(numeric:true) 的字符串（这里直接给比较函数用）
function naturalCompare(a, b) {
  const sa = String(a ?? '')
  const sb = String(b ?? '')
  return sa.localeCompare(sb, undefined, { numeric: true, sensitivity: 'base' })
}

// 取用于排序的名字：去掉 [AN]/[ASP]/[官] 这类前缀标记，保留真实模型名
function sortName(row) {
  let n = String(row.title ?? row.model ?? '')
  n = n.replace(/^\[[^\]]*\]\s*/, '')   // 去 [xxx] 前缀
  n = n.replace(/^✓\s*/, '').replace(/^[☑☐]\s*/, '')
  return n.toLowerCase().trim()
}

function categorize(model, info) {
  const name = `${model.name ?? ''} ${model.id ?? ''}`
  const hay = `${name} ${model.description ?? ''}`

  if (SPECIAL_RE.test(hay)) return 'special'
  if (GEN_RE.test(hay)) return 'generative'

  const mods = info.inputModalities ?? []
  if (mods.includes('image') || mods.includes('audio') || mods.includes('video')) return 'multimodal'
  if (MULTIMODAL_RE.test(hay)) return 'multimodal'

  if (info.toolUpdate !== undefined) return 'agent'
  if (AGENT_RE.test(hay)) return 'agent'

  return 'chat'
}

export function apply(ctx) {
  // 加载即探针：证明这份源码真的被引擎 require 到了。
  // 默认关闭（启动期同步 IO），需要时 DSH_MO_PROBE=1 重启引擎打开。
  if (process.env.DSH_MO_PROBE === '1') try {
    const home = process.env.HOME ?? ''
    const dir = home + '/.dsh/dsh-go/plugins/local-model-organizer/data'
    fs.mkdirSync(dir, { recursive: true })
    const f = dir + '/probe.log'
    try { if (fs.statSync(f).size > 49152) fs.writeFileSync(f, '') } catch {}
    fs.appendFileSync(f, new Date().toISOString() + ' apply() loaded\n')
  } catch {}
  let sessionController = ctx.get('sessionController')
  let sessionRemote = ctx.get('remote.session')
  let configEditor = ctx.get('configEditor')
  let modelController = ctx.get('modelController')

  ctx.inject(['sessionController'], (sc) => {
    sessionController = sc.sessionController ?? sessionController
  })
  ctx.inject(['remote.session'], (sr) => {
    sessionRemote = sr['remote.session'] ?? sessionRemote
  })
  ctx.inject(['configEditor'], (ce) => {
    configEditor = ce.configEditor ?? configEditor
  })

  ctx.inject(['dshGo'], (bridge) => {
    const dshGo = bridge.dshGo
    // llm 服务必须每次现取：ctx.get 是快照，dshGo 注入时若 llm 的 fiber 还没激活、
    // 或引擎热重载换了实现，一次性 const 会永远停在 undefined / 旧对象上，
    // 导致 loadModels 静默走「读不到就沿用缓存」的分支，面板再也不更新。
    let llm = ctx.get('llm')
    const LLM = () => { const fresh = ctx.get('llm'); if (fresh) llm = fresh; return llm }
    // 排障探针：把刷新判定的原始值写进插件目录 probe.log（上限 ~48KB），MT 可读。
    const PROBE = (() => { try { return process.env.DSH_MO_PROBE === '1' } catch { return false } })()
    const probe = (msg) => {
      if (!PROBE) return
      try {
        const home = process.env.HOME ?? ''
        const dir = home + '/.dsh/dsh-go/plugins/local-model-organizer/data'
        fs.mkdirSync(dir, { recursive: true })
        const f = dir + '/probe.log'
        try { if (fs.statSync(f).size > 49152) fs.writeFileSync(f, '') } catch {}
        fs.appendFileSync(f, new Date().toISOString() + ' ' + msg + '\n')
      } catch {}
    }

    let currentProvider = ''       // 当前渠道筛选；'' = 显示全部
    let currentSelection = null    // 当前会话选中的模型
    let deleteMode = false         // 模型编辑模式开关
    const selected = new Set()     // 编辑模式勾选的模型 key（providerId:modelId）
    const testResults = new Map()  // 通断测试结果：key -> { ok, at, error }
    const testingKeys = new Set()  // 正在测试中的模型 key
    const deletedDuringTest = new Set()  // 测试期间被删的模型 key：队列取到就跳过，不白测
    const slowKeys = new Set()     // 超过阈值未出结果：🟡
    const SLOW_MS = 10000          // 超过 10 秒没结果就标黄
    // 通断测试并发 worker 数。推帧已做 400ms 节流，渲染层不受并发数影响；
    // 并发过高会让结果集中返回、集中触发服务端限流，退避逻辑整批 sleep(10s) 看着像卡死。
    // 3 是实测的速度/稳定平衡点：比 2 快一半，又不像 4+ 那样容易撞限流。
    const TEST_CONCURRENCY = 3
    let testLocale = ''            // 计时器回调推帧用
    let testRun = null             // 当前测试批次 { cancelled: boolean }
    let needReset = true           // 面板被重新打开时置位，下一次刷新立即回到当前模型渠道
    let rowsCache = []             // 最近一次读取的模型，供打开瞬间立即重绘
    let rowsInFlight = null        // 全量读取去重：同一时刻只跑一份，调用方共享结果
    let deleting = false           // 批量删除进行中：暂停轮询与事件刷新，避免和配置写入抢锁
    let panelOpen = false          // 是否有面板实例在线（由 data 生命周期维护）
    let panelRefresh = null        // data 生命周期注入的刷新函数：面板重开时兜底重读
    let panelCfgSig = null         // 上次画面板时的配置签名：用来判断重开时要不要重读
    let moveTarget = ''            // 当前待排序渠道（点三横杠菜单后暂存，供 options 使用）
    let orderChangedAt = 0         // 最近一次成功调整渠道顺序的时刻：让轮询跳过重复的全量重读
    let providerEditMode = false   // 渠道编辑开关：关闭时渠道行只作展示与筛选，不出现勾选/排序入口
    const providerSelected = new Set()  // 渠道编辑模式下勾选的渠道 id（启用/禁用、调序都作用于它）
    const emitters = new Map()     // scope -> emit；面板可能同时存在于多个入口，全部推送

    // ---- 渠道启用 / 禁用 ----
    // 落盘 data/disabled-providers.json（字符串数组）。按 mtime 缓存重读，
    // 手改文件也能在下一次渲染时生效。
    let disabledCache = { at: -2, sz: -1, set: new Set() }
    function disabledSet() {
      try {
        const st = fs.statSync(DISABLED_FILE)
        if (st.mtimeMs === disabledCache.at && st.size === disabledCache.sz) return disabledCache.set
        const a = JSON.parse(fs.readFileSync(DISABLED_FILE, 'utf8'))
        const arr = Array.isArray(a) ? a : Object.keys(a ?? {}).filter((k) => a?.[k])
        disabledCache = { at: st.mtimeMs, sz: st.size, set: new Set(arr.filter((x) => typeof x === 'string' && x)) }
        return disabledCache.set
      } catch (e) {
        // 文件被删掉 / 被手改成坏 JSON：必须以「空」为准并显式清掉缓存，
        // 否则删了 disabled-providers.json 也没有任何效果，只能重启引擎。
        // （写入走临时文件 + rename 的原子路径，读不到半截文件，不需要为写入竞争兜底。）
        if (e?.code === 'ENOENT' || e instanceof SyntaxError) {
          disabledCache = { at: -2, sz: -1, set: new Set() }
          return disabledCache.set
        }
        // 其它瞬时错误（权限、磁盘）：沿用上次结果，别把用户禁用过的渠道一次性放出来
        if (disabledCache.at !== -2) return disabledCache.set
        return new Set()
      }
    }
    function saveDisabled(set) {
      try {
        if (!DISABLED_FILE) return false
        fs.mkdirSync(DISABLED_DIR, { recursive: true })
        // 原子写：先写临时文件再 rename，读侧永远看不到半截 JSON（否则会命中上面的 SyntaxError 分支被清空）
        const tmp = DISABLED_FILE + '.tmp'
        fs.writeFileSync(tmp, JSON.stringify([...set].sort(), null, 2) + '\n')
        fs.renameSync(tmp, DISABLED_FILE)
        return true
      } catch { return false }
    }
    // 禁用变更后必须广播：App 的「选择模型」弹窗把目录缓存在 status==='ready' 的 store 里，
    // 只在收到 llm/adapters-updated 时才重取（与 local-channel-failover 同规格）。
    function broadcastCatalogChanged() {
      try {
        const l = LLM()
        if (l && typeof l.emitAdaptersUpdated === 'function') l.emitAdaptersUpdated()
      } catch {}
      try { ctx.emit?.('llm/adapters-updated') } catch {}
    }
    // 覆写模型目录方法：把已禁用渠道整组从弹窗目录里去掉。
    // 0.3.0 起模型目录在 modelController.catalog()（旧引擎仍是 sessionController.modelCatalog）。
    // 只包一层并打标记，和 local-channel-failover 的包装可以叠加（各自调 orig）。
    const catalogFiltered = new WeakMap()
    function installCatalogFilter() {
      try {
        // 服务可能晚于本插件就绪：现取一次，取不到再等下一次注入回调
        const fresh = (() => { try { return ctx.get?.('sessionController') ?? null } catch { return null } })()
        if (fresh) sessionController = fresh.sessionController ?? fresh
        const freshMc = (() => { try { return ctx.get?.('modelController') ?? null } catch { return null } })()
        if (freshMc) modelController = freshMc.modelController ?? freshMc
        const targets = []
        if (modelController && typeof modelController.catalog === 'function') targets.push([modelController, 'catalog'])
        if (sessionController && typeof sessionController.modelCatalog === 'function') targets.push([sessionController, 'modelCatalog'])
        if (sessionRemote && typeof sessionRemote.modelCatalog === 'function' && sessionRemote !== sessionController) targets.push([sessionRemote, 'modelCatalog'])
        for (const [svc, method] of targets) {
          let done = catalogFiltered.get(svc)
          if (done && done.has(method)) continue
          if (!svc[method].__moDisabledFilter) {
            const orig = svc[method]
            const wrapper = async function (...args) {
              const out = await Reflect.apply(orig, this, args)
              try {
                if (!out || !Array.isArray(out.groups)) return out
                const off = disabledSet()
                if (off.size === 0) return out
                const groups = out.groups.filter((g) => !(g && g.id && off.has(g.id)))
                if (groups.length === out.groups.length) return out
                out.groups = groups
                out.routableProviders = groups.map((g) => g.id)
                return out
              } catch { return out }
            }
            wrapper.__moDisabledFilter = true
            svc[method] = wrapper
          }
          if (!done) { done = new Set(); catalogFiltered.set(svc, done) }
          done.add(method)
        }
        if (targets.length > 0) probe('catalog filter installed')
      } catch (e) { probe('catalog filter failed: ' + String(e && e.message || e).slice(0, 80)) }
    }
    // 现取当前引擎的模型目录入口：0.3.x 是 modelController.catalog()，0.2.x 是旧方法。
    function currentCatalog() {
      try {
        const freshMc = (() => { try { return ctx.get?.('modelController') ?? null } catch { return null } })()
        if (freshMc) modelController = freshMc.modelController ?? freshMc
      } catch {}
      if (modelController && typeof modelController.catalog === 'function') return { svc: modelController, method: 'catalog' }
      try {
        const freshSc = (() => { try { return ctx.get?.('sessionController') ?? null } catch { return null } })()
        if (freshSc) sessionController = freshSc.sessionController ?? freshSc
      } catch {}
      if (sessionController && typeof sessionController.modelCatalog === 'function') return { svc: sessionController, method: 'modelCatalog' }
      if (sessionRemote && typeof sessionRemote.modelCatalog === 'function') return { svc: sessionRemote, method: 'modelCatalog' }
      return null
    }
    // ---- 动态定位模型渠道配置入口（不再写死 llm-pi-ai / 本机路径，方便移植）----
    // 候选入口 id：官方固定为 llm-pi-ai；换机器 / 换 profile 时若改了 id，按插件名兜底
    const LLM_PLUGIN_NAMES = ['@deepseek-ai/dsh-llm-pi-ai']
    let llmEntryCache = null       // 最近一次找到的 entry 对象（edit 前重新校验一次）
    let llmEntrySig = ''           // 缓存时 entries() 的签名，防止 entry 热重载后失效
    function findLlmEntry() {
      // entry 是活跃对象：热重载后 fiber 变化，edit() 会校验并抛错，这里只做快速缓存
      const entries = (() => { try { return configEditor?.entries?.() ?? [] } catch { return [] } })()
      if (entries.length === 0) return llmEntryCache ?? null
      // 1) 优先按插件名精确匹配（名 = 注册的包名，唯一）
      let hit = entries.find((e) => LLM_PLUGIN_NAMES.includes(e?.options?.name)) ?? null
      // 2) 回退 id 匹配
      if (!hit) hit = entries.find((e) => e?.options?.id === 'llm-pi-ai') ?? null
      // 3) 回退：任何一个带 providers 配置的入口（换名字后也能用）
      if (!hit) {
        hit = entries.find((e) => {
          const cfg = e?.options?.config
          return cfg && typeof cfg === 'object' && cfg.providers && typeof cfg.providers === 'object'
        }) ?? null
      }
      llmEntryCache = hit
      return hit
    }
    // configuration() 行查找：同三级规则（插件名 → id → 有 providers 配置）
    function findLlmConfigRow() {
      try {
        const rows = configEditor?.configuration?.() ?? []
        if (!Array.isArray(rows) || rows.length === 0) return null
        return rows.find((r) => LLM_PLUGIN_NAMES.includes(r?.entry?.options?.name))
          ?? rows.find((r) => r?.entry?.options?.id === 'llm-pi-ai')
          ?? rows.find((r) => {
            const cfg = r?.entry?.options?.config
            return cfg && typeof cfg === 'object' && cfg.providers && typeof cfg.providers === 'object'
          })
          ?? null
      } catch { return null }
    }
    // 备份目录：优先随 profile patch 文件（configEditor.documentPath）所在目录推导，
    // 换机器 / 换 profile 路径也能找到正确位置；拿不到时回退 <HOME>/.dsh/dsh-go/backups。
    // documentPath 形如 <home>/.dsh/profiles/web/cordis.patch.yml：去掉末三级即 <home>/.dsh。
    function backupDir() {
      try {
        const doc = configEditor?.documentPath
        if (typeof doc === 'string' && doc.length > 0) {
          const parts = doc.split('/').filter(Boolean)
          if (parts.length >= 4) {
            const base = '/' + parts.slice(0, -3).join('/')
            return base + '/dsh-go/backups'
          }
        }
      } catch {}
      // 兜底：用 HOME 环境变量动态拼（引擎必有），不写死 /root
      const home = (() => { try { return process.env.HOME ?? '' } catch { return '' } })()
      return home ? home + '/.dsh/dsh-go/backups' : '.dsh/dsh-go/backups'
    }
    // ---- 渠道自动切换插件的摘除状态 ----
    // 网关类渠道余额不足时会被 local-channel-failover 摘除；此时通断测试走 llm/stream
    // 会被它转移到别的渠道，测到的是别人的正常响应，误判绿点。这里直接读它的 state.json，
    // 对已摘除渠道直接判红，既不发无效请求、也不被转移。状态权威归 failover，只读不改。
    const FAILOVER_STATE = (() => {
      try {
        const doc = configEditor?.documentPath
        if (typeof doc === 'string' && doc.length > 0) {
          const parts = doc.split('/').filter(Boolean)
          if (parts.length >= 4) return '/' + parts.slice(0, -3).join('/') + '/dsh-go/plugins/local-channel-failover/data/state.json'
        }
      } catch {}
      const home = (() => { try { return process.env.HOME ?? '' } catch { return '' } })()
      return home ? home + '/.dsh/dsh-go/plugins/local-channel-failover/data/state.json' : ''
    })()
    let failoverCache = { mtime: 0, state: {} }
    function deadChannel(providerId, modelId) {
      try {
        if (!FAILOVER_STATE) return null
        // 读 mtime，变了才重读，避免每个模型都解析 JSON
        let mtime = 0
        try { mtime = fs.statSync(FAILOVER_STATE).mtimeMs } catch { return null }
        if (mtime !== failoverCache.mtime) {
          failoverCache = { mtime, state: JSON.parse(fs.readFileSync(FAILOVER_STATE, 'utf8')) }
        }
        const st = failoverCache.state
        // 整渠道摘除（model=null）或该模型被摘除，都算停用
        const hit = st?.[providerId]
        if (!hit) return null
        if (hit.model && modelId && hit.model !== modelId) return null
        return hit
      } catch { return null }
    }
    // 推送给所有打开的入口（某个入口不可见时也更新，保证切回来是对的）
    // 始终读取 rowsCache 保证模型列表最新；推帧做 trailing 合并：冷却期内的多次请求只发最后一帧
    let pushTimer = null
    let pushPending = null
    const flushPush = () => {
      pushTimer = null
      if (!panelOpen) { pushPending = null; return }
      const loc = pushPending
      pushPending = null
      pushAll.lastAt = Date.now()
      // 本函数由 setTimeout/setInterval 直接调用：buildData 抛错就是未捕获异常（进程崩）
      let data
      try { data = buildData(rowsCache, loc) } catch { return }
      for (const e of emitters.values()) { try { e(data) } catch {} }
    }
    const pushAll = (loc, force) => {
      if (!panelOpen) return
      pushPending = loc
      if (force) {
        // 强制立即推送：取消在途定时器，清掉排队，直接出帧
        if (pushTimer) { clearTimeout(pushTimer); pushTimer = null }
        flushPush()
        return
      }
      if (pushTimer) return
      // 统一 400ms 节流：模型多时过高频率推帧会让 App 丢帧/卡顿，反而看不到中间红点；
      // 最终结果由测试结束时的 force 推送保证必达
      const gap = 400
      const wait = gap - (Date.now() - (pushAll.lastAt || 0))
      if (wait <= 0) flushPush()
      else pushTimer = setTimeout(flushPush, wait)
    }

    const zhCache = new Map()   // 原文 -> 中文译文，避免重复翻译
    const MS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

    // 微软 Edge 浏览器内置翻译端点：不需要任何 token，靠 Edge 指纹头放行
    const MS_TRANSLATE_HEADERS = {
      'content-type': 'application/json',
      accept: '*/*',
      'sec-ch-ua': '"Microsoft Edge";v="123", "Not:A-Brand";v="8", "Chromium";v="123"',
      'sec-mesh-client-os': 'Windows',
      'sec-mesh-client-edge-channel': 'stable',
      'sec-mesh-client-edge-version': '123.0.0.0',
      'user-agent': MS_UA,
    }

    // 微软翻译：一次可传多条，返回数组；失败返回 null
    async function microsoftTranslate(texts, to = 'zh-Hans') {
      try {
        const url = `https://edge.microsoft.com/translate/translatetext?from=&to=${to}&isEnterpriseClient=false`
        const res = await fetch(url, {
          method: 'POST',
          headers: MS_TRANSLATE_HEADERS,
          body: JSON.stringify(texts.map((t) => t.slice(0, 1000))),
          signal: AbortSignal.timeout(12000),
        })
        if (!res.ok) return null
        const json = await res.json()
        if (!Array.isArray(json)) return null
        return json.map((it) => {
          const t = it?.translations?.[0]?.text
          return typeof t === 'string' ? t : ''
        })
      } catch { return null }
    }

    // 单条包装，保持旧调用点不变
    async function translateMicrosoft(text) {
      const out = await microsoftTranslate([text])
      return out?.[0]?.trim().slice(0, 300) ?? ''
    }

    // 把报错翻成中文：只走微软 Edge 翻译，失败保留原文（不调用任何模型，零 token）
    async function translateError(text) {
      if (!text) return ''
      if (zhCache.has(text)) return zhCache.get(text)
      const ms = await translateMicrosoft(text)
      if (ms) { zhCache.set(text, ms); return ms }
      return ''
    }

    // 错误详情的后台翻译队列：不放进测试队列里等待，同时最多 2 个请求，译好再刷新
    const trQueue = []
    let trRunning = 0
    function scheduleTranslate(key, text, locale) {
      trQueue.push({ key, text, locale })
      const pump = () => {
        while (trRunning < 2 && trQueue.length > 0) {
          const job = trQueue.shift()
          const rec = testResults.get(job.key)
          if (!rec || rec.ok || rec.yellow || rec.translated) continue
          trRunning++
          translateError(job.text)
            .then((zhText) => {
              const r2 = testResults.get(job.key)
              if (r2 && !r2.ok && !r2.yellow) {
                r2.errorZh = zhText || ''
                r2.translated = true
                pushAll(job.locale)
              }
            })
            .catch(() => {})
            .finally(() => { trRunning--; pump() })
        }
      }
      pump()
    }

    // 账户级限流 / 配额耗尽：这类失败不代表模型不通，要退避重试而不是直接标红
    // 只把真正的"临时限流"当限流；额度/余额不足是明确失败，不重试不暂停，
    // 否则一批额度不足的模型会让每个都暂停10秒，看起来卡住不测了
    const RATE_LIMIT_RE = /(429|rate.?limit|too many requests|请求过于频繁|限流)/i
    function isRateLimited(text) {
      return typeof text === 'string' && RATE_LIMIT_RE.test(text)
    }

    // 致命错误：模型确实不可用（凭证/模型不存在/网络/超时/参数被服务端拒绝）。
    // 非对话模型（向量/语音/生成）用 chat 格式测时会有"能力不匹配"类报错，
    // 那不代表模型坏了，只要不是致命错误就算通，避免错删。
    // 400/422 invalid_request 明确算失败：max_tokens 超限、模型不存在等参数级拒绝
    // 都走这里，避免「测试通、实际用不了」。但"Use /v1/videos"这类端点重定向
    // 提示属于能力不匹配（模型本身可用），由下面 isEndpointRedirect 单独豁免。
    const FATAL_RE = /(400|401|403|404|422|unauthorized|forbidden|not\s*found|invalid\s*(api\s*)?key|invalid_request|bad\s*request|authentication|余额不足|insufficient|model\s*(not\s*exist|does\s*not\s*exist|not\s*found|unavailable)|connection\s*refused|network|enotfound|timeout|timed\s*out|econnreset|socket\s*hang\s*up)/i
    // 服务端提示"这是个视频/图像模型，请用 /v1/videos(/images)"：测试用的 chat
    // 端点不对而已，模型本身可用。这种不判致命，非对话模型照旧宽松放行。
    const ENDPOINT_REDIRECT_RE = /use\s*\/v1\/(videos|images|audio)|is\s*an?\s*(image|video|audio|music)\s*model/i
    function isFatalError(text) {
      return typeof text === 'string' && FATAL_RE.test(text)
    }

    // 内容级错误：部分网关余额不足时返回 HTTP 429 + {"error":{"message":"insufficient balance"}}，
    // 引擎的 openai-completions 适配层把它读成一个普通分片（不是 error finish），
    // 只看 sawData/sawStop 会误判绿点。这里不猜分片字段，递归收集分片里所有字符串
    // （error.message / text / 任意嵌套），拿高置信度错误短语匹配；命中即判失败。
    // ping 正常模型不会返回这些文案，避免误伤。
    const CONTENT_ERROR_RE = /(余额不足|余额耗尽|额度不足|额度已尽|额度耗尽|账户余额|账号余额|insufficient\s*(balance|quota|credit|funds)|quota\s*(exceeded|exhausted|run\s*out)|out\s*of\s*(balance|credit|quota)|balance\s*(insufficient|exhausted|run\s*out)|no\s*(balance|credit|quota)|payment\s*required|402\s*payment|invalid\s*api\s*key|api\s*key.{0,24}(invalid|incorrect|not\s*valid|expired)|unauthorized|authentication\s*(failed|error)|模型不存在|model.{0,24}(not\s*found|does\s*not\s*exist|unavailable)|account.{0,24}(suspended|disabled|blocked))/i
    // 从任意分片里抽出所有可读字符串：分片自带的 error 对象、text 字段、或整段 JSON 兜底。
    // 深度和数量都设上限，避免异常结构拖慢测试。
    function chunkStrings(chunk, depth = 0) {
      if (depth > 4) return []
      if (typeof chunk === 'string') return [chunk]
      if (!chunk || typeof chunk !== 'object') return []
      const out = []
      for (const [k, v] of Object.entries(chunk)) {
        if (typeof v === 'string') out.push(v)
        else if (v && typeof v === 'object') out.push(...chunkStrings(v, depth + 1))
      }
      if (out.length === 0) {
        try { out.push(JSON.stringify(chunk)) } catch {}
      }
      return out
    }
    function contentErrorText(chunk) {
      for (const s of chunkStrings(chunk)) {
        if (CONTENT_ERROR_RE.test(s)) return s
      }
      return ''
    }

    // 无结果 / 被中止：没拿到任何分片就被打断（超时、abort、空流）。
    // 这类判不出通不通，只标黄灯，不写错误文案、不进错误详情。
    const ABORT_RE = /(abort|timed?\s*out|timeout|超时|中止|被取消|signal\s*is\s*aborted)/i
    function isNoReply(text) {
      return typeof text === 'string' && ABORT_RE.test(text)
    }

    // 从本地凭据文件按 refs.<apiKeyEnv> 现读密钥（进程环境变量不一定注入）。
    // 只在插件进程内使用，绝不写进视图、data 或日志。
    const CREDENTIALS_FILE = (() => {
      const home = (() => { try { return process.env.HOME ?? '' } catch { return '' } })()
      return home ? home + '/.dsh/.credentials.yaml' : ''
    })()
    let credCache = { mtime: 0, refs: {} }
    function credentialRef(refName) {
      if (!refName || !CREDENTIALS_FILE) return ''
      try {
        const st = fs.statSync(CREDENTIALS_FILE)
        if (st.mtimeMs !== credCache.mtime) {
          const txt = fs.readFileSync(CREDENTIALS_FILE, 'utf8')
          const m = txt.match(/^refs:\s*$/m)
          let refs = {}
          if (m) {
            const lines = txt.slice(m.index + m[0].length).split('\n')
            for (const line of lines) {
              if (/^\S/.test(line) && line.trim() !== '') break
              const mm = line.match(/^\s{1,4}([A-Za-z0-9_.-]+)\s*:\s*['"]?([^'"\s#]+)['"]?\s*(?:#.*)?$/)
              if (mm) refs[mm[1]] = mm[2]
            }
          }
          credCache = { mtime: st.mtimeMs, refs }
        }
        return String(credCache.refs[refName] ?? process.env[refName] ?? '')
      } catch { return String(process.env[refName] ?? '') }
    }

    // 直接从配置文件读取某渠道的 baseURL / apiKey / api 类型，供「直连测试」使用。
    // 解耦 local-channel-failover：不经过 llm.prepareCall / llm.stream，就不会被切流到别的渠道。
    // 配置键名随 PROVIDER 的 apiKeyEnv 走，只在本地进程里读内存 / 本地文件，不落盘、不外发。
    function directProviderConfig(providerId) {
      try {
        const p = readConfigProviders()?.[providerId]
        if (!p || typeof p !== 'object') return null
        const baseURL = String(p.baseURL ?? '')
        const apiKeyEnv = String(p.apiKeyEnv ?? '')
        if (!/^https?:\/\//i.test(baseURL) || !apiKeyEnv) return null
        const apiKey = credentialRef(apiKeyEnv)
        if (!apiKey) return null
        return { baseURL: baseURL.replace(/\/+$/, ''), apiKey, api: String(p.api ?? 'openai-completions') }
      } catch { return null }
    }

    // 直连 chat/completions 最小请求（max_tokens=8）测通断，完全绕开引擎渠道切换。
    // 返回 { ok, error, status, yellow }；超时/中止 → 黄灯，其余错误 → 红灯。
    async function directProbe(cfg, modelId, signal) {
      const url = /\/chat\/completions$/i.test(cfg.baseURL) ? cfg.baseURL : cfg.baseURL + '/chat/completions'
      const controller = new AbortController()
      const timer = setTimeout(() => { try { controller.abort() } catch {} }, 15000)
      const onAbort = () => { try { controller.abort() } catch {} }
      if (signal) {
        if (signal.aborted) { clearTimeout(timer); return { ok: false, yellow: true, error: 'aborted' } }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        const res = await fetch(url, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + cfg.apiKey,
          },
          body: JSON.stringify({
            model: modelId,
            messages: [{ role: 'user', content: 'ping' }],
            max_tokens: 8,
            stream: false,
          }),
        })
        const text = await res.text()
        let payload = null
        try { payload = JSON.parse(text) } catch {}
        const msg = String(payload?.error?.message ?? payload?.message ?? text.slice(0, 200) ?? '')
        if (!res.ok) {
          return {
            ok: false,
            status: res.status,
            error: msg || ('HTTP ' + res.status),
            yellow: res.status === 408 || res.status === 504,
          }
        }
        // 200 但内容里带 error（少数网关把错误包在 200 里）
        if (payload?.error) return { ok: false, status: res.status, error: msg || '上游返回错误', yellow: false }
        return { ok: true, status: res.status, error: '' }
      } catch (err) {
        const e = String(err?.message ?? err)
        return { ok: false, yellow: /abort|timeout|timed out/i.test(e), error: e }
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
      }
    }

    // 非对话 / 特殊渠道可能没有 chat/completions 端点，仍走引擎做宽松判定。
    // 只有能直连的 openai-completions 渠道才彻底解耦；这类渠道即使直连不可用也不回退引擎，
    // 否则又会被 failover 接管而误判绿点。
    async function testModel(providerId, modelId, run, cat) {
      const key = `${providerId}:${modelId}`
      const direct = directProviderConfig(providerId)
      if (direct && direct.api === 'openai-completions') {
        const r = await directProbe(direct, modelId, run.controller.signal)
        if (run.cancelled || run.controller.signal.aborted) return { cancelled: true }
        if (r.ok) testResults.set(key, { ok: true, at: Date.now(), error: '', stack: '', rate: false, loose: false, direct: true })
        else if (r.yellow) testResults.set(key, { ok: false, yellow: true, at: Date.now(), error: '', stack: '', rate: false, direct: true })
        else testResults.set(key, { ok: false, at: Date.now(), error: r.error, stack: '', rate: isRateLimited(r.error), direct: true })
        const rec0 = testResults.get(key)
        return { ok: !!r.ok, error: rec0?.yellow ? '' : r.error, yellow: !!rec0?.yellow }
      }
      const nonChat = cat === 'special' || cat === 'generative'
      const outerSignal = run.controller.signal
      const controller = new AbortController()
      const timer = setTimeout(() => { try { controller.abort() } catch {} }, 15000)
      // 超过 SLOW_MS 还没结果就标黄；只改显示，不中断请求
      const slowTimer = setTimeout(() => {
        if (!run.cancelled && !outerSignal.aborted) { slowKeys.add(key); pushAll(testLocale) }
      }, SLOW_MS)
      const onOuterAbort = () => { setTimeout(() => { try { controller.abort() } catch {} }, 0) }
      // 外层已被取消：两个定时器必须先清掉再走，否则每个被取消的模型都会留下一个 10/15 秒的壳
      if (outerSignal.aborted) {
        clearTimeout(timer)
        clearTimeout(slowTimer)
        return { cancelled: true }
      }
      outerSignal.addEventListener('abort', onOuterAbort)
      // 渠道已被「渠道自动切换」摘除（余额不足/额度用完/密钥失效等）：
      // 真实请求会被它转移到别的渠道，测到的是别人的正常响应、误判绿点。
      // 这里读它的权威状态直接判红，不发无效请求、副标题显示原因。
      const dead = deadChannel(providerId, modelId)
      if (dead && !run.cancelled) {
        clearTimeout(timer); clearTimeout(slowTimer)
        outerSignal.removeEventListener('abort', onOuterAbort)
        const reason = String(dead.kind || dead.cause || '渠道已停用')
        testResults.set(key, { ok: false, at: Date.now(), error: reason, stack: '', rate: false, dead: true })
        return { ok: false, error: reason, yellow: false }
      }
      let ok = false
      let error = ''
      let stack = ''
      let failed = false       // 明确失败（error / aborted / 抛异常 / 内容错误文案）
      let contentError = false // 文本分片里扫到高置信度错误文案（如余额不足）
      let sawData = false      // 收到过真实数据分片
      let sawStop = false      // 收到正常终止
      let stage = 'prepare'
      try {
        const llmNow = LLM()
        if (!llmNow?.prepareCall) throw new Error('引擎不支持模型调用')
        // 测试必须镜像真实对话的请求参数：不写死 maxTokens=8，而是让引擎解析出
        // 该模型实际配置的默认 maxTokens（未声明时引擎补 128000），再原样发起。
        // 否则会出现「测试通、实际用不了」：服务端按真实 max_tokens 拒绝超限请求。
        const prepared = await llmNow.prepareCall({ provider: providerId, model: modelId }, controller.signal)
        const messages = [{
          id: `test-${Date.now()}-${Math.random().toString(16).slice(2)}`,
          role: 'user',
          content: [{ type: 'text', text: 'ping' }],
          source: { kind: 'user' },
        }]
        stage = 'stream'
        for await (const chunk of prepared.stream({ ...prepared.config, messages, signal: controller.signal })) {
          if (chunk?.type === 'finish') {
            if (chunk.reason?.kind === 'error') {
              failed = true
              const f = chunk.reason.failure ?? chunk.reason.error ?? {}
              error = String(f.message ?? f.code ?? '调用失败')
            } else if (chunk.reason?.kind === 'aborted') {
              failed = true
              error = 'aborted'
            } else {
              sawStop = true
            }
          } else {
            // 非 finish 分片（可能是 text-delta、usage，或某些网关带 error 字段的怪分片）
            sawData = true
            // 内容级检查：网关余额不足时引擎把 {"error":{"message":"insufficient balance"}}
            // 当一个普通分片吐出来（HTTP 429 但无 error finish），只看分片会误判绿点。
            // 递归扫分片里所有字符串，命中错误文案就判红。
            const bad = contentErrorText(chunk)
            if (bad) {
              contentError = true
              failed = true
              if (!error) error = bad.trim().slice(0, 200)
            }
          }
        }
      } catch (err) {
        failed = true
        error = `[${stage}] ` + (err?.message ?? String(err))
        stack = String(err?.stack ?? '').split('\n').slice(0, 8).join('\n')
      } finally {
        clearTimeout(timer)
        clearTimeout(slowTimer)
        slowKeys.delete(key)
        outerSignal.removeEventListener('abort', onOuterAbort)
      }
      // 已取消：不写结果，避免把中断误判成红点
      if (run.cancelled || outerSignal.aborted) return { cancelled: true }
      // 能连上且正常拿到数据（无错误、无内容错误）才算绿
      ok = !failed && (sawData || sawStop)
      let loose = false
      // 内容错误（余额不足等）绝不走宽松豁免，必须红点
      if (!ok && !contentError && nonChat && failed && !isFatalError(error) && !isRateLimited(error)) {
        ok = true
        loose = true   // 非对话模型的能力不匹配类报错，模型本身可用
      }
      // 端点重定向（视频/图像模型走 /v1/videos 等）也不算致命，但内容错误不走此豁免
      if (!ok && !contentError && failed && ENDPOINT_REDIRECT_RE.test(error)) {
        ok = true
        loose = true
      }
      // 三色语义（用户定稿）：
      //   绿 = 能连得上、正常返回；
      //   黄 = 没有返回结果（空流 / 超时 / 被中止）；
      //   红 = 返回了错误（连不上 / 认证失败 / 余额不足 / error finish 等）。
      // isNoReply 优先：超时/中止虽然 error 非空，也按「没有返回结果」归黄；
      // 但只要扫到内容错误（余额不足等），一律红，不降级成黄。
      const noReply = !ok && !contentError &&
        ((!sawData && !sawStop && !error) || isNoReply(error))
      if (ok) {
        testResults.set(key, { ok, at: Date.now(), error, stack, rate: false, loose })
      } else if (noReply) {
        testResults.set(key, { ok: false, yellow: true, at: Date.now(), error: '', stack: '', rate: false })
      } else {
        testResults.set(key, { ok: false, at: Date.now(), error, stack, rate: isRateLimited(error) })
      }
      const rec0 = testResults.get(key)
      return { ok, error: rec0?.yellow ? '' : error, yellow: !!rec0?.yellow }
    }

    // 渠道顺序以配置键序为准：引擎按名排序做变更比较，纯换序不会触发重新注册，
      // listProviders() 会一直停在启动时的顺序，所以面板必须自己按配置顺序排列。
      // 三级来源：override 层（现读文件，dsh-go 写完立刻可见）→ inherited 层 → 加载器活配置。
      // 面板重载 / 配置写入 / 渠道删除会让前两级短暂读不到：抛错或连续读到空就回退上一次结果，
      // 避免「删一个渠道」被误判成「所有渠道都没了」而把面板刷成空白。
      let cfgProvCache = null        // 上一次成功读到的 providers 对象
      let cfgProvMiss = 0            // 连续读不到的次数
      function readConfigProviders() {
        const tryRow = () => {
          const row = findLlmConfigRow()
          const ov = row?.override?.providers
          if (ov && typeof ov === 'object' && Object.keys(ov).length > 0) return ov
          const inh = row?.inherited?.providers
          if (inh && typeof inh === 'object' && Object.keys(inh).length > 0) return inh
          return null
        }
        const tryEntry = () => {
          const entry = findLlmEntry()
          const p = entry?.options?.config?.providers
          return p && typeof p === 'object' ? p : null
        }
        let found = null
        try { found = tryRow() } catch {}
        if (!found) { try { found = tryEntry() } catch {} }
        if (found) {
          cfgProvCache = found
          cfgProvMiss = 0
          return found
        }
        // 读不到：连续 3 次才认账（用户确实清空了全部渠道），否则沿用上次
        cfgProvMiss += 1
        return cfgProvMiss >= 3 ? null : cfgProvCache
      }

    function configProviderOrder() {
        const p = readConfigProviders()
        return p ? Object.keys(p) : []
      }

    // 按给定渠道键序重排已缓存的 rows：同渠道的行保持组内原序。
    // 渠道列表顺序来自 rows 里各渠道首次出现的先后，所以重排 rows 就等于重排渠道框；
    // 没有出现在 order 里的渠道统一排到最后，不丢行。
    function reorderRowsByProviders(rows, order) {
      if (!Array.isArray(rows) || rows.length === 0) return rows
      if (!Array.isArray(order) || order.length === 0) return rows
      const pos = new Map()
      for (let i = 0; i < order.length; i++) if (!pos.has(order[i])) pos.set(order[i], i)
      const LAST = order.length
      const buckets = new Map()
      for (const r of rows) {
        const k = pos.has(r.providerId) ? pos.get(r.providerId) : LAST
        let b = buckets.get(k)
        if (!b) { b = []; buckets.set(k, b) }
        b.push(r)
      }
      const out = []
      for (const k of [...buckets.keys()].sort((a, b) => a - b)) out.push(...buckets.get(k))
      return out
    }

    // 配置里模型数组的条数：给了 pid 就只数该渠道，否则数全部。
    // 用来和面板显示的条数对照，判断是否已对齐。
    function configProviders() {
        return readConfigProviders()
      }

    // 配置侧签名：渠道 id + 该渠道模型 id 列表（含顺序），用于判断「配置里的渠道/模型有没有变」。
    // 只数条数会漏掉「同渠道换模型但条数不变」的情况，所以逐条取模型 id。
    // 增删渠道、增删模型、换序都会变；轮询拿它和上一轮比对，变了就立刻整表刷新。
    function configSignature() {
      const p = readConfigProviders()
      if (!p) return ''
      return Object.keys(p).map((id) => {
        const ms = Array.isArray(p[id]?.models) ? p[id].models : []
        return id + ':' + ms.map((m) => m?.id ?? m?.name ?? '?').join(',')
      }).join('\u0000')
    }

    // all 可由调用方传入：渲染路径上已经读过一遍配置，别为了数条数再读一遍整份 YAML
    function configModelCount(all, pid) {
      const cfg = all ?? configProviders()
      if (!cfg) return 0
      if (pid) {
        const one = cfg[pid]
        return one && Array.isArray(one.models) ? one.models.length : 0
      }
      let n = 0
      for (const v of Object.values(cfg)) if (Array.isArray(v?.models)) n += v.models.length
      return n
    }

    // 全量读取：provider 之间并发，模型信息解析限并发 8，最终顺序仍严格等于引擎渠道/模型原序
    async function loadModels() {
      const llm = LLM()
      if (!llm) { probe('loadModels: llm service MISSING'); return { rows: [], providerCount: 0, engineSig: '', ok: false } }
      // 轮询 / 动作 / 事件可能同时触发，全部复用同一份在途结果，避免并发轰引擎
      if (rowsInFlight) return rowsInFlight
      rowsInFlight = (async () => {
        // 渠道刚被删时引擎的 provider 注册表可能短暂抛错：读不到就沿用上一次的列表
        let base
        try { base = llm.listProviders() } catch (e) { base = null; probe('listProviders threw: ' + String(e && e.message || e).slice(0, 80)) }
        if (!Array.isArray(base)) { probe('listProviders not-array, keep rowsCache=' + rowsCache.length); return { rows: rowsCache, providerCount: 0, engineSig: '', ok: false } }
        /**
         * ⚠️ **`listProviders()` 返回空时改用配置渠道**（2026-12-09 补）。
         *
         * 本机引擎 0.2.2-rc.1 实测该接口恒返回空数组 —— failover 的启动诊断
         * 跨 11 个进程、377 个样本全部是 `listProviders=0 个`
         * （同期 `listModels` 是 function、适配器也确实加载了模型）。
         *
         * 而下面的流程是「base 为空 ⇒ providers 为空 ⇒ tasks 为空 ⇒ rows 为空」，
         * 也就是**整个模型管理面板会显示成空白**，用户看到的是「一个模型都没有」，
         * 与「面板坏了」无从区分。这条依赖不能留。
         *
         * 兜底两级（base 为空时才走）：
         *   ① `sessionController.modelCatalog()` —— 模型选择器的权威目录，
         *      覆盖内置 + 插件注册的全部渠道（本机约 36 个），最完整；
         *   ② 配置里的渠道键 —— 仅 13 个 custom 渠道，但至少不是全空。
         * 拿到 base 后照常逐个调 `llm.listModels(id)`，只要模型能列出来面板就能显示。
         * 两级都拿不到就维持原状（返回空，让上层保留 rowsCache）。
         *
         * listProviders() 将来恢复可用时这段不生效，行为与改动前完全一致。
         */
        if (base.length === 0) {
          // 首选 `sessionController.modelCatalog()`：它是模型选择器的权威目录，
          // 覆盖内置 + 插件注册的全部渠道（本机实测约 36 个），
          // 比只看配置（13 个 custom 渠道）完整得多。
          try {
            const cat = currentCatalog()
            const catalog = cat ? await cat.svc[cat.method]() : null
            const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
            const seen = new Set()
            const fromCatalog = []
            for (const g of groups) {
              const id = String(g?.id ?? '')
              if (id === '' || seen.has(id)) continue
              seen.add(id)
              fromCatalog.push({ id, name: String(g?.name ?? id) })
            }
            if (fromCatalog.length > 0) {
              base = fromCatalog
              probe(`listProviders 为空，改用 modelCatalog ${base.length} 个`)
            }
          } catch (e) {
            probe('modelCatalog fallback threw: ' + String(e && e.message || e).slice(0, 60))
          }
        }
        if (base.length === 0) {
          // 次选：配置里的渠道（至少能看出配置存在哪些，虽然不含内置/插件渠道）
          const cfgProviders = configProviders()
          if (cfgProviders) {
            base = Object.keys(cfgProviders).map((id) => ({
              id,
              name: String(cfgProviders[id]?.displayName ?? id),
            }))
            probe(`modelCatalog 也不可用，改用配置渠道 ${base.length} 个`)
          }
        }
        // 引擎侧签名：注册表里真实存在的 provider id 集合。dsh-go 删渠道会同时改配置和引擎注册表，
        // 两边任一先变都能被轮询捕获；读不到（ok:false）时保留上一次签名，避免误判断。
        const engineSig = base.map((p) => String(p.id)).join('\u0000')
        // 以 dsh-go 配置为准：custom-* 渠道若已从配置删除就不显示（引擎注册表可能残留）；
        // 非 custom 的内置路由保留，跟随引擎
        const order = configProviderOrder()
        const configured = new Set(order)
        const alive = base.filter((p) => !String(p.id).startsWith('custom-') || configured.has(p.id))
        // 按配置键序重排；配置里没有的渠道（内置路由）保持引擎顺序排在后面
        const rank = new Map(order.map((id, i) => [id, i]))
        const providers = alive
          .map((p, i) => ({ p, i, r: rank.has(p.id) ? rank.get(p.id) : order.length + i }))
          .sort((a, b) => a.r - b.r)
          .map((x) => x.p)
        const perProvider = await Promise.all(providers.map(async (provider) => {
          try { return await llm.listModels(provider.id) } catch { return [] }
        }))
        // 展开成一维任务表，下标即最终输出顺序
        const tasks = []
        providers.forEach((provider, pi) => {
          for (const model of perProvider[pi] ?? []) tasks.push({ provider, model })
        })
        const rows = new Array(tasks.length)
        let cursor = 0
        const LIMIT = 8
        const worker = async () => {
          while (cursor < tasks.length) {
            const i = cursor++
            const { provider, model } = tasks[i]
            let info = {}
            try { info = await llm.resolveModelInfo(provider.id, model.id) } catch {}
            rows[i] = {
              cat: categorize(model, info),
              provider: provider.name ?? provider.id,
              providerId: provider.id,
              model: model.id,
              title: model.name ?? model.id,
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(LIMIT, tasks.length || 1) }, worker))
        return { rows: rows.filter(Boolean), providerCount: providers.length, engineSig, ok: true }
      })().finally(() => { rowsInFlight = null })
      return rowsInFlight
    }

    async function readCurrentSelection() {
      try {
        const cat = currentCatalog()
        if (!cat) { probe('readCurrentSelection: no model catalog'); return null }
        const catalog = await cat.svc[cat.method]()
        const def = catalog?.default
        if (def?.provider && def?.model) return { provider: def.provider, model: def.model }
        probe('readCurrentSelection: catalog has no default')
      } catch (e) { probe('readCurrentSelection threw: ' + String(e && e.message || e).slice(0, 80)) }
      return null
    }

    // 分类分组缓存：rows 引用 + 当前渠道不变时复用，避免每次勾选都对全表做 5 轮 filter
    // 同时缓存每条 row 的固定部分（key / action / 基础标题），勾选时只重拼标记位
    let viewCache = { rows: null, map: new Map() }  // 按渠道缓存 viewBase：切换渠道免重算全表
    let itemCache = new Map()
    let lastData = null             // 最近一次 buildData 结果，供勾选增量更新
    let lastBase = null             // 上一次 buildData 用的渠道视图（检测切渠道）
    let lastDataLocale = ''         // 对应的语言
    const rowLoc = new Map()        // key -> { cat, index }：行在分类数组中的位置

    // 字节数：桥按 UTF-8 字节计，中文一个字 3 字节，用 TextEncoder 实测才准（字符串 length 只是字符数）
    const byteEncoder = typeof TextEncoder === 'function' ? new TextEncoder() : null
    const bytesOf = (v) => {
      try {
        const s = typeof v === 'string' ? v : JSON.stringify(v)
        if (typeof s !== 'string') return Infinity
        return byteEncoder ? byteEncoder.encode(s).length : s.length * 3
      } catch { return Infinity }
    }

    // 把一份完整 data 变成若干 patch effect：单块 ≤ PATCH_BUDGET，最多 PATCH_MAX 块。
    // 为什么要拆：动作返回的 patch 超过 16384 字节会被桥整条拒收（bad-effect），
    // App 端就什么都不更新，看起来像按钮坏了。拆成多块后 JSON Merge Patch 会按顺序合并，结果一致。
    function patchEffects(data, reserved = 0) {
      const slots = Math.max(1, PATCH_MAX - reserved)
      const whole = bytesOf(data)
      if (whole <= PATCH_BUDGET) return [{ patch: data }]
      const chunks = []
      let cur = {}
      let size = 2   // {}
      let dropped = 0
      for (const [k, v] of Object.entries(data)) {
        const vs = bytesOf(v)
        const cost = vs + bytesOf(k) + 4
        if (size + cost > PATCH_BUDGET && Object.keys(cur).length > 0) {
          chunks.push(cur); cur = {}; size = 2
        }
        // 单字段自己就超预算（某个分类里塞了几百个模型）：跳过它，保留 App 上的旧内容，
        // 比整条 patch 被拒收好得多 —— 后者会让分页、勾选标记全部停在旧状态。
        if (size + cost > PATCH_BUDGET) { dropped++; continue }
        cur[k] = v
        size += cost
      }
      if (Object.keys(cur).length > 0) chunks.push(cur)
      const out = chunks.slice(0, slots).map((c) => ({ patch: c }))
      if (out.length === 0) dropped = 1
      if (dropped > 0 || chunks.length > PATCH_MAX) probe('patch split: chunks=' + chunks.length + ' sent=' + out.length + ' dropped=' + dropped + ' bytes=' + whole)
      return out
    }

    // 动作返回值：toast 在前，patch 按块跟在后面。一次响应 ≤ 4 个 effect（协议 effectsPerInvoke），
    // 所以拆块时必须把 toast 占的槽位一起算进去 —— 否则大模型量下 4 块 patch + 1 块 toast = 5 块，
    // 又会被桥整条拒收。
    function reply(toast, data) {
      const out = []
      if (typeof toast === 'string' && toast.length > 0) out.push({ toast })
      if (data && typeof data === 'object') out.push(...patchEffects(data, out.length))
      return out
    }

    function getViewBase(rows, prov) {
      // rows 引用变了（引擎重读）：整表缓存失效
      if (viewCache.rows !== rows) { viewCache = { rows, map: new Map() } }
      const hit = viewCache.map.get(prov || '')
      if (hit) return hit
      const providerMap = new Map()
      for (const r of rows) if (!providerMap.has(r.providerId)) providerMap.set(r.providerId, r.provider)
      // 渠道已被删除：回落到全部渠道（调用方会同步修正 currentProvider）
      if (prov && !providerMap.has(prov)) return getViewBase(rows, '')
      const rows2 = prov ? rows.filter((r) => r.providerId === prov) : rows
      const groups = {}
      for (const cat of CATEGORIES) groups[cat.key] = []
      // 同一分类内按厂家聚合：先出现的厂家整组前置，组内保持引擎原序，避免 deepseek/qwen 被拆散
      for (const cat of CATEGORIES) {
        const bucket = rows2.filter((r) => r.cat === cat.key)
        if (bucket.length === 0) continue
        const famOrder = []
        const famMap = new Map()
        for (const r of bucket) {
          const fam = modelFamily(r)
          if (!famMap.has(fam)) { famMap.set(fam, []); famOrder.push(fam) }
          famMap.get(fam).push(r)
        }
        for (const fam of famOrder) {
          const grp = famMap.get(fam).slice().sort((a, b) => naturalCompare(sortName(a), sortName(b)))
          groups[cat.key].push(...grp)
        }
      }
      const providerList = [...providerMap.entries()].map(([id, name]) => ({ id, name: String(name).replace(/\u200b/g, '') }))
      const keys = rows2.map((r) => `${r.providerId}:${r.model}`)
      const base = { rows, prov, providerMap, providerList, rows2, groups, keys, total: rows2.length }
      viewCache.map.set(prov || '', base)
      itemCache = new Map()
      rowLoc.clear()   // 视图结构变了，行位置失效，避免增量勾选串位
      lastData = null
      return base
    }
    // 渠道是否还在当前模型集合里
    function providerExists(rows, id) {
      if (!id) return false
      for (const r of rows) if (r.providerId === id) return true
      return false
    }

    // 渠道显示顺序的唯一来源：配置键序在前（与面板渠道列表一致），
    // 配置里没有的内置渠道按引擎注册顺序跟后面；已不在 rows 里的渠道剔除。
    // order 可由调用方传入：一次渲染里只读一遍 profile 配置，别为每个函数各读一遍（35 KB YAML × N 次）。
    function orderedProviderIds(rows, order) {
      const alive = new Set()
      for (const r of rows) if (!alive.has(r.providerId)) alive.add(r.providerId)
      const out = []
      for (const id of (order ?? configProviderOrder())) if (alive.has(id)) out.push(id)
      for (const r of rows) if (!out.includes(r.providerId)) out.push(r.providerId)
      return out
    }

    // 勾选的渠道被删后筛选状态必须失效，否则后续每次刷新都在筛一个不存在的渠道。
    // 失效后不再回落到「全部」，自动切到渠道列表的第一个（和面板渠道框第一行同序）。
    function sanitizeProvider(rows, order) {
      if (currentProvider && !providerExists(rows, currentProvider)) {
        const first = orderedProviderIds(rows, order)[0] ?? ''
        currentProvider = first === currentProvider ? '' : first
      }
      if (moveTarget && !providerExists(rows, moveTarget)) moveTarget = ''
      // 勾选里残留已删渠道：留着会让启用/禁用写到不存在的条目上
      if (providerSelected.size > 0) {
        const aliveProv = new Set(rows.map((r) => r.providerId))
        for (const id of [...providerSelected]) if (!aliveProv.has(id)) providerSelected.delete(id)
      }
      // 勾选里残留已删渠道的模型：留着会让批量删除对不存在的条目写配置
      if (selected.size > 0) {
        const alive = new Set(rows.map((r) => `${r.providerId}:${r.model}`))
        for (const k of [...selected]) if (!alive.has(k)) selected.delete(k)
      }
    }

    function buildData(rows, locale) {
      const zh = !String(locale ?? '').startsWith('en')
      const pick = (a) => (zh ? a.zh : a.en)
      // 整份 profile 配置只读一遍：下面要用「渠道键序」和「每个渠道的模型条数」两样东西，
      // 各读一次就是每次渲染解析两遍 35 KB YAML，常驻面板时白烧 CPU。
      const cfgAll = configProviders()
      const cfgOrder = cfgAll ? Object.keys(cfgAll) : []
      sanitizeProvider(rows, cfgOrder)   // 勾选的渠道被删：先退回全部渠道，再拼数据
      // 分组 + key 数组走缓存；勾选只影响标记位，不重建结构
      const base = getViewBase(rows, currentProvider)
      currentProvider = base.prov
      // 切换渠道时（即使命中缓存）重置行级缓存，避免 itemCache/rowLoc 串到别的渠道
      if (lastBase !== base) {
        itemCache = new Map()
        rowLoc.clear()
        lastData = null
        lastBase = base
      }
      const { groups, keys: keyList, total } = base

      const out = {
        summary: '', modelTitle: '', providerList: [], providerTitle: '', providerEditActions: [], sortSyncActions: [], currentProvider,
        providerDisableAction: [], providerSortAction: [],
        cancelSelectAction: [], confirmDeleteAction: [],
        deleteMode,
        editActions: [], deleteModeLabel: '',
        toolActions: [], testLabel: '', errorTitle: '', errorBlocks: [],
        chat: [], multimodal: [], generative: [], special: [], agent: [],
        catTitle_chat: '', catTitle_multimodal: '', catTitle_generative: '', catTitle_special: '', catTitle_agent: '',
      }
      // 渠道列表：非编辑模式是纯 list；编辑模式下每行 = 勾选行 + 名称末尾的调序图标，
      // 点名称只勾选、点 ☰ 只展开上移/下移，两个动作互不干扰。
      const rowsOut = []
      const configIds = new Set(cfgOrder)
      const movable = base.providerList.filter((p) => configIds.has(p.id))
      const fixed = base.providerList.filter((p) => !configIds.has(p.id))
      const ordered = [...movable, ...fixed]
      const offProviders = disabledSet()
      for (let i = 0; i < ordered.length; i++) {
        const { id, name } = ordered[i]
        const canMove = configIds.has(id)
        const isOff = offProviders.has(id)
        // 上移 / 下移菜单放在被调序渠道这一行的上面（不是列表顶部）
        if (providerEditMode && canMove && id === moveTarget) {
          const ci = movable.findIndex((p) => p.id === id)
          const canUp = ci > 0
          const canDown = ci < movable.length - 1
          if (canUp) rowsOut.push({
            type: 'list',
            items: [{
              title: pick({ zh: '↑ 上移', en: '↑ Move up' }),
              action: { id: 'provider-move', args: { dir: 'up' } },
              icon: 'menu',
            }],
          })
          if (canDown) rowsOut.push({
            type: 'list',
            items: [{
              title: pick({ zh: '↓ 下移', en: '↓ Move down' }),
              action: { id: 'provider-move', args: { dir: 'down' } },
              icon: 'menu',
            }],
          })
        }
        const offTag = isOff ? pick({ zh: ' · 已禁用', en: ' · disabled' }) : ''
        const shownTitle = (id === currentProvider ? '✓ ' : '') + name + offTag
        if (!providerEditMode) {
          // 未开启渠道编辑：纯展示/筛选，不显示勾选与调序入口
          rowsOut.push({
            type: 'list',
            items: [{
              title: shownTitle,
              ...(canMove ? {} : { subtitle: pick({ zh: '引擎内置', en: 'Built-in' }) }),
              action: { id: 'filter-provider', args: { provider: id === currentProvider ? '' : id } },
            }],
          })
          continue
        }
        // 渠道编辑：点行 = 勾选/取消（启用/禁用、调序都作用于勾选集合）。
        // 行内不再放图标：App 的可点组件（actions / list 项）尺寸由 App 定，
        // 放进去就是一个方块，比行高还大；调序入口改到按钮组的「调整顺序」。
        const checked = providerSelected.has(id)
        // 编辑模式行首已是 ☐/☑，「当前」标记放名称末尾，避免与行首勾选标叠成重复标记
        rowsOut.push({
          type: 'list',
          items: [{
            title: (checked ? '☑ ' : '☐ ') + name + offTag +
              (id === currentProvider ? pick({ zh: ' · 当前', en: ' · current' }) : ''),
            ...(canMove ? {} : { subtitle: pick({ zh: '引擎内置 · 不可调序', en: 'Built-in · fixed order' }) }),
            action: { id: 'toggle-provider-select', args: { provider: id } },
          }],
        })
      }
      out.providerList = rowsOut
      // 折叠框标题带渠道数量和已禁用数量
      const offCount = ordered.filter((p) => offProviders.has(p.id)).length
      out.providerTitle = pick({
        zh: `渠道（${ordered.length}${offCount > 0 ? `，禁用 ${offCount}` : ''}）`,
        en: `Providers (${ordered.length}${offCount > 0 ? `, ${offCount} off` : ''})`,
      })
      // 渠道编辑按钮组：编辑开关 + 全选 + 启用/禁用（同一个按钮，按勾选状态切换文案）+ 排序入口。
      // 启用/禁用与调整顺序拆成两个独立按钮，在视图里用 row 并排同一行，减少一行占位。
      const selIds = ordered.map((p) => p.id).filter((id) => providerSelected.has(id))
      const selAllOff = selIds.length > 0 && selIds.every((id) => offProviders.has(id))
      const toggleLabel = selIds.length === 0
        ? pick({ zh: '禁用渠道', en: 'Disable' })
        : selAllOff
          ? pick({ zh: `启用选中 ${selIds.length}`, en: `Enable ${selIds.length}` })
          : pick({ zh: `禁用选中 ${selIds.length}`, en: `Disable ${selIds.length}` })
      out.providerEditActions = [{
        label: providerEditMode
          ? pick({ zh: '渠道编辑 · 开', en: 'Provider edit · on' })
          : pick({ zh: '渠道编辑', en: 'Provider edit' }),
        action: 'toggle-provider-edit',
        icon: 'edit',
      }]
      if (providerEditMode) {
        const allChecked = ordered.length > 0 && ordered.every((p) => providerSelected.has(p.id))
        out.providerEditActions.push({
          label: pick({ zh: allChecked ? '取消全选' : '全选', en: allChecked ? 'Clear' : 'All' }),
          action: 'provider-select-all',
          icon: 'check',
        })
        out.providerDisableAction = [{
          label: toggleLabel,
          action: 'set-provider-enabled',
          icon: selAllOff ? 'play' : 'stop',
        }]
        out.providerSortAction = [{
          label: moveTarget
            ? pick({ zh: '调整顺序 · 开', en: 'Order · on' })
            : pick({ zh: '调整顺序', en: 'Order' }),
          action: 'begin-provider-sort',
          icon: 'menu',
        }]
      }
      // 同步模型：把面板里的模型集合与顺序整批写回配置，dsh-go 模型列表数量随之对齐
      out.sortSyncActions = [
        {
          label: pick({ zh: '同步模型', en: 'Sync models' }),
          action: 'sync-model-order',
          icon: 'refresh',
        },
        {
          label: pick({ zh: '撤销同步', en: 'Undo sync' }),
          action: 'restore-models',
          icon: 'retry',
        },
      ]

      const dmFlag = deleteMode ? '1' : '0'
      const isCurrent = (r) =>
        currentSelection !== null &&
        r.providerId === currentSelection.provider &&
        r.model === currentSelection.model

      // 不设条数上限：每个分类的模型全部渲染。
      // 唯一的例外是桥的 32 KiB 整帧上限（约 200 个模型以上就会撞到）：真到那一步才按字节预算
      // 截断，并明确写出还剩多少没显示 —— 否则整帧被拒收，面板会永久停在旧数据上，比截断更糟。
      let catBudget = DATA_BUDGET - 3500   // 预留给渠道框、按钮组、错误详情
      for (const cat of CATEGORIES) {
        const bucket = groups[cat.key] ?? []
        const items = []
        let dropped = 0
        for (let i = 0; i < bucket.length; i++) {
          const r = bucket[i]
          const key = `${r.providerId}:${r.model}`
          // 当前模型：✓ 放标题最前（和渠道一致）；通断点放最后，统一右对齐
          const health = testResults.get(key)
          // 三色（用户定稿）：绿=能连上且正常返回；黄=没有返回结果（空流/超时/中止，
          // 含测试中超过阈值的慢点）；红=返回了错误（连不上/认证失败/余额不足/限流等）。
          // 限流是明确的错误返回，归红；副标题仍带「限流」文案区分。
          const dot = (slowKeys.has(key) && !health) || health?.yellow
            ? '🟡'
            : (health === undefined ? '' : (health.ok ? '🟢' : '🔴'))
          // 模型行的错误码不翻译，直接显示原文（翻译只保留在「翻译报错」面板）
          let shownErr = health && !health.ok && !health.yellow ? health.error : ''
          const rateTag = health?.rate ? (zh ? '限流 · ' : 'rate-limited · ') : ''
          if (shownErr && health?.dead) shownErr = (zh ? '渠道已停用 · ' : 'Channel disabled · ') + shownErr
          const failNote = shownErr ? ` · ${rateTag}${shownErr}` : ''
          const note = testingKeys.has(key)
            ? (zh ? ' · 测试中…' : ' · testing…')
            : failNote
          const title = (deleteMode
            ? (selected.has(key) ? '☑ ' : '☐ ')
            : (isCurrent(r) ? '✓ ' : '')) + r.title
          // 逐条渲染缓存：勾选某一个时，其余条目直接复用上一帧对象，省掉整表重建
          const sig = `${dmFlag}\u0000${title}\u0000${note}\u0000${dot}`
          const cached = itemCache.get(key)
          let item
          if (cached !== undefined && cached.sig === sig) {
            item = cached.item
          } else {
            item = {
              title,
              subtitle: r.provider + note,
              ...(dot ? { trailing: dot } : {}),
              action: deleteMode
                ? { id: 'toggle-select', args: { key } }
                : { id: 'select', args: { provider: r.providerId, model: r.model } },
            }
            itemCache.set(key, { sig, item })
          }
          const cost = bytesOf(item)
          // 留 240 字节给「还有 N 个未显示」那一行，不然提示行自己会把预算顶爆
          if (catBudget - cost < 240) { dropped = bucket.length - i; break }
          catBudget -= cost
          items.push(item)
          rowLoc.set(key, { cat: cat.key, index: items.length - 1 })
        }
        if (dropped > 0) {
          items.push({
            title: zh ? `…还有 ${dropped} 个未显示（筛一个渠道查看）` : `…${dropped} more hidden (filter a provider)`,
            tone: 'muted',
          })
        }
        out[cat.key] = items
        // 分类标题带数量（真实总数，不是渲染条数）
        out['catTitle_' + cat.key] = (zh ? cat.label.zh : cat.label.en) + '（' + bucket.length + '）'
      }

      // 编辑模式按钮组（随开关显隐）
      out.deleteModeLabel = pick({ zh: '模型编辑', en: 'Edit' })
      if (deleteMode) {
        out.deleteModeLabel += pick({ zh: ' · 开', en: ' · on' })
      }
      // 一个视图里只能有一个 primary 动作，多了会被 App 全部降级成普通按钮（主次全丢）。
      // 模型框里的主按钮是「测试通断」，所以这里不再标 primary。
      out.editActions = [
        { label: out.deleteModeLabel, action: 'toggle-delete', icon: 'edit' },
      ]
      if (deleteMode) {
        // 先比数量再逐项比对：大部分场景下 O(1) 就能判定“没全选”
        const allChecked = keyList.length > 0 &&
          selected.size >= keyList.length &&
          keyList.every((k) => selected.has(k))
        out.editActions.push({
          label: pick({ zh: allChecked ? '取消全选' : '全选', en: allChecked ? 'Clear' : 'All' }),
          action: 'select-all',
        })
        out.cancelSelectAction = [{
          label: pick({ zh: '取消', en: 'Cancel' }),
          action: 'cancel-select',
        }]
        out.confirmDeleteAction = [{
          label: pick({ zh: selected.size > 0 ? `删除模型 ${selected.size}` : '删除模型', en: selected.size > 0 ? `Delete ${selected.size} models` : 'Delete models' }),
          action: 'confirm-delete',
        }]
      }

      // 失败详情与限流统计：一次遍历同时拿到，避免对全表重复 filter
      let rateCount = 0
      let pendingCount = 0
      const failRows = []
      const rateRows = []   // 限流的模型合并成一条汇总，不逐条刷屏
      if (testResults.size > 0) {
        const rows2 = base.rows2
        for (let i = 0; i < rows2.length; i++) {
          const r = rows2[i]
          const h = testResults.get(`${r.providerId}:${r.model}`)
          if (h === undefined) continue
          if (h.yellow) { pendingCount++; continue }   // 没拿到结果：黄灯，不进错误详情
          if (h.rate) { rateCount++; rateRows.push(r); continue }
          if (!h.ok) failRows.push(r)
        }
      }
      // 详情区最多列 20 条：标题必须说清楚「一共几个、列了几个」，
      // 否则和实际能看到的条数对不上，会被当成漏报。
      const errTotal = failRows.length + (rateCount > 0 ? 1 : 0)
      const shownBlocks = Math.min(failRows.length, 20) + (rateCount > 0 ? 1 : 0)
      out.errorTitle = errTotal > 0
        ? (errTotal === shownBlocks
          ? pick({ zh: `错误详情（${errTotal}）`, en: `Errors (${errTotal})` })
          : pick({ zh: `错误详情（${errTotal}，列 ${shownBlocks}）`, en: `Errors (${errTotal}, showing ${shownBlocks})` }))
        : pick({ zh: '错误详情', en: 'Errors' })
      out.errorBlocks = []
      if (rateCount > 0) {
        const names = rateRows.slice(0, 12).map((r) => r.title).join('、') + (rateCount > 12 ? '…' : '')
        out.errorBlocks.push({
          type: 'text',
          text: (zh ? `限流 ${rateCount} 个（已自动退避重试）：` : `Rate-limited ${rateCount} (auto-backed off): `) + names,
          style: { size: 'caption', maxLines: 20 },
        })
      }
      for (const r of failRows.slice(0, 20)) {
        const h = testResults.get(`${r.providerId}:${r.model}`)
        const body = String((zh ? (h?.errorZh || h?.error) : h?.error) ?? '').slice(0, 300)
        out.errorBlocks.push({
          type: 'text',
          text: `${r.title}（${r.provider}）\n${body}`,
          style: { size: 'caption', maxLines: 20 },
        })
      }

      // 测试按钮：测试中显示「取消测试」，再点即停
      out.testLabel = testRun
        ? pick({ zh: '取消测试', en: 'Cancel' })
        : pick({ zh: '测试通断', en: 'Test' })
      out.toolActions = [{ label: out.testLabel, action: 'test-visible', icon: testRun ? 'stop' : 'check' }]

      // 标题数字只显示当前视图（本渠道）的模型数量；后面附该渠道的配置条数，一眼看出是否已对齐
      const cfgTotal = configModelCount(cfgAll, currentProvider)
      const align = cfgTotal > 0 && cfgTotal !== total
        ? (zh ? ` · 配置 ${cfgTotal}` : ` · config ${cfgTotal}`)
        : ''
      out.modelTitle = zh
        ? `模型（${total}${pendingCount > 0 ? `，无响应 ${pendingCount}` : ''}${rateCount > 0 ? `，限流 ${rateCount}` : ''}）${align}`
        : `Models (${total}${pendingCount > 0 ? `, ${pendingCount} no reply` : ''}${rateCount > 0 ? `, ${rateCount} limited` : ''})${align}`
      // 收尾总预算：上面按分类控制了模型行的字节，但错误详情（最多 20 条报错）不受那个预算管，
      // 一旦叠上去仍可能把整帧顶过 32 KiB，被桥整帧拒收。这里从错误详情末尾往回砍，
      // 优先牺牲折叠区（默认收起，看不见），保住模型列表和按钮。
      let frameBytes = bytesOf(out)
      while (frameBytes > DATA_BUDGET && out.errorBlocks.length > 0) {
        out.errorBlocks.pop()
        if (out.errorBlocks.length === 0) {
          out.errorTitle = (zh ? '错误详情（已省略，逐条测试查看）' : 'Errors (omitted, test per channel)')
        }
        frameBytes = bytesOf(out)
      }
      if (frameBytes > DATA_BUDGET) probe('frame still over budget: ' + frameBytes + 'B')

      lastData = out
      lastDataLocale = String(locale ?? '')
      return out
    }

    // 增量勾选：模型很多时避免整表 rebuild，只复制 data + 替换被勾选那一行
    function toggleSelectPatch(key, locale) {
      // 没有可复用的上一帧、或语言变了、或该行不在视图里：回退全量
      if (!lastData || String(locale ?? '') !== lastDataLocale || !rowLoc.has(key)) {
        return buildData(rowsCache, locale)
      }
      const loc = rowLoc.get(key)
      const arr = lastData[loc.cat]
      if (!Array.isArray(arr) || !arr[loc.index]) return buildData(rowsCache, locale)
      const zh = !String(locale ?? '').startsWith('en')
      const pick = (a) => (zh ? a.zh : a.en)
      const old = arr[loc.index]
      // 只换勾选标记（☑/☐），保留其它字段（红绿点/错误/测试中文字）
      const marked = selected.has(key)
      const newTitle = (marked ? '☑ ' : '☐ ') + String(old.title ?? '').replace(/^[☑☐]\s*/, '')
      const newItem = { ...old, title: newTitle, action: { id: 'toggle-select', args: { key } } }
      const newArr = arr.slice()
      newArr[loc.index] = newItem
      const data = { ...lastData, [loc.cat]: newArr }
      // 更新随勾选变化的两个字段：删除按钮文案 + 全选按钮文案
      data.confirmDeleteAction = [{
        label: pick({ zh: selected.size > 0 ? `删除模型 ${selected.size}` : '删除模型', en: selected.size > 0 ? `Delete ${selected.size} models` : 'Delete models' }),
        action: 'confirm-delete',
      }]
      if (deleteMode) {
        // 全选判定：数量不等时 O(1) 短路，只有数量恰好相等才遍历校验一次。
        // 不再从按钮文案反推（includes('取消') 依赖 zh/en 文案永不改动，脆弱易错）
        const keys = getViewBase(rowsCache, currentProvider).keys
        const allChecked = keys.length > 0 &&
          selected.size === keys.length &&
          keys.every((k) => selected.has(k))
        data.editActions = lastData.editActions.map((a) =>
          a.action === 'select-all'
            ? { ...a, label: pick({ zh: allChecked ? '取消全选' : '全选', en: allChecked ? 'Clear' : 'All' }) }
            : a)
      }
      // 同步 lastData，保证连续勾选基于最新帧。
      // 这里不写 itemCache：缓存签名是 buildData 的四段格式（编辑模式/标题/note/通断点），
      // 当年按两段写入，键永远对不上，等于每次都白写 —— 直接交给下一帧 rebuild 更省事。
      lastData = data
      return data
    }

    // 只改勾选、筛选这类本地状态时，先比对配置签名：签名没变才复用缓存重绘（否则每点一次都要全量重扫），
    // 签名变了（或缓存为空）就立即回源重读引擎，避免点了按钮还吐旧数据。
    // 回源是慢活，2.5 秒内完成就用新数据出帧；超时先吐旧帧、后台完成后强制推帧，避免撞面板 3 秒响应窗口。
    async function patchNow(locale) {
      const rows = rowsCache
      const sig = configSignature()
      const stale = rows.length === 0 || (sig && sig !== panelCfgSig)
      if (!stale) return patchEffects(buildData(rows, locale))
      const load = loadModels().then((r) => {
        rowsCache = r.rows
        if (sig) panelCfgSig = sig
        return r.rows
      })
      const raced = await Promise.race([load, new Promise((res) => { setTimeout(() => res(null), 2500) })])
      if (raced) return patchEffects(buildData(raced, locale))
      load.then(() => pushAll(locale, true)).catch(() => {})
      return patchEffects(buildData(rows, locale))
    }

    // ---- 对话里报错文本的翻译 ----
    const ERR_HINT_RE = /(error|failed|fail|exception|timeout|timed out|refused|denied|invalid|unauthorized|forbidden|not found|429|401|403|404|500|502|503|超时|失败|错误|拒绝|无效)/i
    let lastErrMsgId = null
    let lastErrMsgSession = null   // 长按那次的对话，跨对话不沿用
    let lastErrShowOriginal = false
    const errZhCache = new Map()

    // 取一条消息的纯文本
    function messageText(session, messageId) {
      if (!session || !messageId) return ''
      let events = []
      try { events = session.ownEvents?.() ?? [] } catch { return '' }
      for (const e of events) {
        if (e?.type !== 'assistant/message') continue
        const msg = e?.data?.message
        if (!msg || msg.id !== messageId) continue
        const content = msg.content
        if (!Array.isArray(content)) return ''
        return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()
      }
      return ''
    }

    // 判定一条文本算不算「本轮报错」：必须有出错字样/错误特征，且内容确实是英文为主
    // —— 光提到 error/timeout 这类词的中文长回复不算，否则会抓到正常聊天
    const ZH_ERR_HINT_RE = /(本轮出错|本轮报错|出错|报错|错误|失败)/
    const HAS_EN_RE = /[A-Za-z]{4,}/
    function isErrorish(text) {
      if (!text || !HAS_EN_RE.test(text)) return false
      if (!ZH_ERR_HINT_RE.test(text) && !ERR_HINT_RE.test(text)) return false
      const t = text.trim()
      if (t.length > 200) return false                       // 报错通常很短，长的是正常回复
      const cjk = (t.match(/[\u4e00-\u9fff]/g) ?? []).length
      if (cjk > 25) return false                             // 中文一大片就是中文回复
      // 需要像报错的样子，不能只是顺口提了一句
      const STRONG = /(^|\n)\s*(error|exception|traceback|panic|fatal|http)[:\s]|HTTP\/?\d?(\.\d)?\s*[45]\d\d|(^|\n)\s*at\s+\S+\s*\(|(E[A-Z]{3,}|TimeoutError|ConnectionError|AuthError)/i
      return STRONG.test(t)
    }

    // 找最近一条精准错误：优先工具报错（带工具名与错误码），其次助手消息里的报错行，
    // 都没有就退回最后一条助手消息，保证不会空手
    function lastErrorText(session) {
      if (!session) return ''
      let events = []
      try { events = session.ownEvents?.() ?? [] } catch { return '' }
      const textOf = (content) => Array.isArray(content)
        ? content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()
        : ''
      // 工具名，用于给报错加定位
      const callName = new Map()
      for (const e of events) {
        if (e?.type === 'tool/call' && e?.data?.callId) callName.set(e.data.callId, e?.data?.name ?? '')
      }
      // 第零遍：本轮以错误结束（最贴近「本轮出错」）
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]
        if (e?.type !== 'turn/end') continue
        const r = e?.data?.reason
        if (r?.kind !== 'error' && r?.kind !== 'aborted') continue
        const f = r?.error ?? {}
        const msg = typeof f?.message === 'string' ? f.message : ''
        const code = f?.code ?? ''
        const one = [code, msg].filter(Boolean).join(' · ').trim()
        if (one && HAS_EN_RE.test(one)) return one
      }

      // 第一遍：最近的工具报错（最精准，带工具名与错误码）
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]
        if (e?.type !== 'tool/result') continue
        const err = e?.data?.error
        if (!err) {
          const t = textOf(e?.data?.message?.content)
          if (isErrorish(t)) return t
          continue
        }
        const name = callName.get(e?.data?.message?.callId) || ''
        const head = [name, err?.code, err?.name].filter(Boolean).join(' · ')
        const body = [err?.reason, textOf(e?.data?.message?.content)].filter(Boolean).join('\n')
        const one = (head + (body ? `\n${body}` : '')).trim()
        if (one && HAS_EN_RE.test(one)) return one
      }
      // 第二遍：助手消息里的报错（没有就返回空，交给空态提示，不拿普通回复凑数）
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]
        if (e?.type !== 'assistant/message') continue
        const text = textOf(e?.data?.message?.content)
        if (text && isErrorish(text)) return text
      }
      return ''
    }

    // 分段翻译（每块 ≤600 字），单块失败重试一次。
    // 返回 { text, complete }：只要有一块没译出来就是 complete=false —— 这种半成品绝不能进缓存，
    // 否则下次点「重试翻译」会直接命中缓存拿回同一份半成品，永远重试不出结果。
    async function translateChunked(text) {
      const lines = text.split('\n')
      const chunks = []
      let cur = ''
      for (const line of lines) {
        if (cur && cur.length + line.length + 1 > 600) { chunks.push(cur); cur = '' }
        cur += (cur ? '\n' : '') + line
      }
      if (cur) chunks.push(cur)
      const out = []
      for (const c of chunks) {
        let t = await translateError(c)
        if (!t) { await new Promise((r) => setTimeout(r, 700)); t = await translateError(c) }
        out.push(t || '')
      }
      const translated = out.filter(Boolean).length
      if (translated === 0) return { text: '', complete: false }
      return {
        text: out.map((t, i) => t || `[未译] ${chunks[i]}`).join('\n'),
        complete: translated === out.length,
      }
    }

    // 短文本整段保留（工具报错通常就几行，过滤会丢关键信息）；长文本才只挑报错行
    function errorLines(text) {
      const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
      if (lines.length <= 6) return lines.join('\n').slice(0, 1200)
      const hit = lines.filter((l) => ERR_HINT_RE.test(l))
      return (hit.length > 0 ? hit : lines).join('\n').slice(0, 1200)
    }

    dshGo.panel('err', {
      view: (s, caps) => {
        const zh = !String(caps?.locale ?? '').startsWith('en')
        return {
          v: 2,
          type: 'stack',
          title: zh ? '错误翻译' : 'Error text',
          children: [
            { type: 'text', text: {$: 'data.hint'}, tone: 'muted' },
            { type: 'stack', children: {$: 'data.blocks'} },
          ],
        }
      },
      data: async (s, emit, info) => {
        const zh = !String(info?.locale ?? '').startsWith('en')
        const empty = (msg) => ({ hint: msg, blocks: [] })
        if (!s.sessionId) { emit(empty(zh ? '请在有对话的页面打开' : 'Open inside a conversation')); return () => {} }
        let session = null
        try { session = ctx.get('sessions')?.get?.(s.sessionId) } catch {}
        // 长按指定的那条只生效一次，用完即清；否则一律重新扫最新
        // 只用「当前对话」的内容：长按那条若属于别的对话，一律不用
        let raw = ''
        if (lastErrMsgId && lastErrMsgSession === s.sessionId) raw = messageText(session, lastErrMsgId)
        lastErrMsgId = null
        if (!raw) raw = lastErrorText(session)
        if (!raw) { emit(empty(zh ? '无报错内容可供翻译' : 'No error text to translate')); return () => {} }

        const src = errorLines(raw)
        const emitView = (t) => emit({
          hint: zh ? '点按钮在原文与译文间切换' : 'Toggle original/translated',
          blocks: [{
            type: 'stack',
            children: [
              { type: 'text', text: t, style: { size: 'caption', maxLines: 20 } },
              { type: 'actions', items: [{
                label: lastErrShowOriginal ? (zh ? '查看译文' : 'Translated') : (zh ? '查看原文' : 'Original'),
                action: { id: 'toggle-err' },
              }] },
            ],
          }],
        })

        if (lastErrShowOriginal) { emitView(src); return () => {} }
        const cached = errZhCache.get(src)
        if (cached) { emitView(cached); return () => {} }
        emit(empty(zh ? '翻译中…' : 'Translating…'))
        const tr = await translateChunked(src)
        const zhText = tr.text
        if (zhText && tr.complete) errZhCache.set(src, zhText)   // 半成品不缓存，重试才有意义
        lastErrShowOriginal = zhText ? false : true
        if (!zhText) {
          emit({
            hint: zh ? '翻译失败，已显示原文（可点重试）' : 'Translation failed; showing original',
            blocks: [{
              type: 'stack',
              children: [
                { type: 'text', text: src, style: { size: 'caption', maxLines: 20 } },
                { type: 'actions', items: [{ label: zh ? '重试翻译' : 'Retry', action: { id: 'retry-err' } }] },
              ],
            }],
          })
          return () => {}
        }
        emitView(zhText)
        return () => {}
      },
      actions: {
        'retry-err': () => ({ refresh: true }),
        'toggle-err': (s, event) => {
          const zh = !String(event.locale ?? '').startsWith('en')
          lastErrShowOriginal = !lastErrShowOriginal
          let session = null
          try { session = ctx.get('sessions')?.get?.(s.sessionId) } catch {}
          let rawT = (lastErrMsgId && lastErrMsgSession === s.sessionId) ? messageText(session, lastErrMsgId) : ''
          if (!rawT) rawT = lastErrorText(session)
          const src = errorLines(rawT)
          const shown = lastErrShowOriginal ? src : (errZhCache.get(src) || src)
          return {
            patch: {
              hint: zh ? '点按钮在原文与译文间切换' : 'Toggle original/translated',
              blocks: [{
                type: 'stack',
                children: [
                  { type: 'text', text: shown, style: { size: 'caption', maxLines: 20 } },
                  { type: 'actions', items: [{
                    label: lastErrShowOriginal ? (zh ? '查看译文' : 'Translated') : (zh ? '查看原文' : 'Original'),
                    action: { id: 'toggle-err' },
                  }] },
                ],
              }],
            },
          }
        },
      },
    })

    // 长按助手消息「翻译报错」→ 记下这条消息并打开面板
    dshGo.on('translate-error', (scope) => {
      lastErrMsgId = scope?.messageId ?? null
      lastErrMsgSession = scope?.sessionId ?? null
      lastErrShowOriginal = false
      return { open: 'panel:err' }
    })

    dshGo.panel('models', {
      view: (s, caps) => {
        // 拉取视图 = 面板被打开：同步复位到当前模型所在渠道，并立即重绘（不等下一次刷新）
        needReset = true
        currentProvider = currentSelection?.provider ?? ''
        moveTarget = ''
        // 面板重开时兜底：配置里的渠道 / 模型和上次画面板时不一致，就先重读一次再渲染，
        // 避免 App 沿用旧快照、必须手点一下才更新
        const openSig = configSignature()
        if (openSig && openSig !== panelCfgSig) {
          panelCfgSig = openSig
          if (typeof panelRefresh === 'function') { try { panelRefresh() } catch {} }
        }
        if (rowsCache.length > 0) {
          const loc = caps?.locale ?? ''
          const data = buildData(rowsCache, loc)
          for (const e of emitters.values()) { try { e(data) } catch {} }
        }
        const zh = !String(caps?.locale ?? '').startsWith('en')
        const label = (c) => (zh ? c.label.zh : c.label.en)
        const children = [
          {
            type: 'actions',
            items: [
              { label: zh ? '模型入口' : 'Model settings', action: 'open-models', icon: 'settings' },
              { label: zh ? '翻译报错' : 'Err zh', action: 'goto-err', icon: 'translate' },
            ],
          },
          // 渠道单独一个框（编辑模式下：点名称勾选，点名称末尾 ☰ 展开上移/下移）
          {
            type: 'collapsible',
            label: { $: 'data.providerTitle' },
            expanded: true,
            children: [
              { type: 'actions', items: { $: 'data.providerEditActions' } },
              {
                type: 'row',
                children: [
                  { type: 'actions', items: { $: 'data.providerDisableAction' } },
                  { type: 'actions', items: { $: 'data.providerSortAction' } },
                ],
              },
              { type: 'stack', children: { $: 'data.providerList' } },
            ],
          },
          // 模型框：与「渠道」并列同款折叠框，标题字体一致
          {
            type: 'collapsible',
            label: { $: 'data.modelTitle' },
            expanded: true,
            children: [
              // 同步模型排序（放在测试通断上方）
              { type: 'actions', items: { $: 'data.sortSyncActions' } },
              // 测试通断按钮（走数据绑定，提示测试中状态）
              { type: 'actions', items: { $: 'data.toolActions' } },
              // 编辑模式按钮组（全选 / 删除选中随开关显隐，走数据绑定）
              { type: 'actions', items: { $: 'data.editActions' } },
              {
                type: 'row',
                children: [
                  { type: 'actions', items: { $: 'data.cancelSelectAction' } },
                  { type: 'actions', items: { $: 'data.confirmDeleteAction' } },
                ],
              },
            ],
          },
        ]
        // 每个分类单独一个框，标题右边带该分类模型数量
        for (const cat of CATEGORIES) {
          children.push({
            type: 'collapsible',
            label: { $: `data.catTitle_${cat.key}` },
            expanded: true,
            children: [{ type: 'list', items: { $: `data.${cat.key}` } }],
          })
        }
        // 错误详情区：固定标题，数量随绑定；默认收起
        children.push({
          type: 'collapsible',
          label: { $: 'data.errorTitle' },
          expanded: false,
          children: [{ type: 'stack', children: { $: 'data.errorBlocks' } }],
        })
        return { v: 2, type: 'stack', title: label({ label: { zh: '模型管理', en: 'Model manager' } }), children }
      },

      data: async (s, emit, info) => {
        let stopped = false
        const scopeKey = JSON.stringify(s ?? {})
        emitters.set(scopeKey, emit)
        panelOpen = true
        probe('models data start scope=' + scopeKey + ' llm=' + (LLM() ? 'ok' : 'MISSING') + ' rowsCache=' + rowsCache.length)
        const locale = info?.locale ?? ''
        let lastCfgSig = null      // 上一次成功读取时的配置签名（渠道 + 模型条数）
        // 推给所有在线入口：App 重开面板可能换了入口键，只推自己那一个会漏，导致必须手点才刷新
        const emitAll = (data) => {
          if (emitters.size === 0) { try { emit(data) } catch {} ; return }
          for (const e of emitters.values()) { try { e(data) } catch {} }
        }
        const refresh = async () => {
          if (stopped) return
          // 首帧用缓存立即出：面板打开瞬间就有内容，不用等 254 个模型逐个 resolveModelInfo。
          // 随后的全量重读照旧覆盖（顺序、状态、名称以引擎最新值为准）。
          if (rowsCache.length > 0) {
            try { emitAll(buildData(rowsCache, locale)); probe('refresh first-frame from cache rows=' + rowsCache.length) } catch {}
          }
          try {
            const res = await loadModels()
            if (stopped) return
            const rows = res.rows
            rowsCache = rows
            // 只在读到值时才更新签名：配置写入 / 引擎重载的间隙读到空，不能当作「渠道全没了」
            const cfgSig = configSignature()
            if (cfgSig) { lastCfgSig = cfgSig; panelCfgSig = cfgSig }
            probe('refresh rows=' + rows.length + ' providers=' + res.providerCount + ' ok=' + res.ok)
            // 面板每次重新打开（view 被重拉）都回到当前模型所在渠道；面板内点选不覆盖
            if (needReset) {
              needReset = false
              const sel = await readCurrentSelection()
              if (stopped) return
              currentSelection = sel ?? null
              currentProvider = sel?.provider ?? ''
            } else if (currentSelection === null) {
              const sel = await readCurrentSelection()
              if (!stopped && sel) {
                currentSelection = sel
                if (!currentProvider) currentProvider = sel.provider
              }
            }
            emitAll(buildData(rows, locale))
          } catch (err) {
            if (!stopped) emitAll({
              summary: '读取模型失败：' + (err?.message ?? String(err)),
              modelTitle: '', providerList: [], providerTitle: '', providerEditActions: [], sortSyncActions: [], currentProvider, deleteMode,
              editActions: [], deleteModeLabel: '',
              toolActions: [], testLabel: '', errorTitle: '', errorBlocks: [],
              chat: [], multimodal: [], generative: [], special: [], agent: [],
              catTitle_chat: '', catTitle_multimodal: '', catTitle_generative: '', catTitle_special: '', catTitle_agent: '',
            })
          }
        }
        await refresh()
        panelRefresh = refresh
        panelCfgSig = configSignature() || panelCfgSig

        // 实时更新（每条路径独立判断，任一变化立即整表刷新，不等用户点）：
        // 1) 配置签名变化：dsh-go 里删/加渠道、增删模型写完配置文件就能看到；
        // 2) 引擎 provider 集合变化：热重载后注册表变了（配置侧可能还没落地）；
        // 3) 常规轮询：测试中不打断。
        // 删除中（插件自己的批量写配置）暂停，避免抢锁。
        let beat = 0
        // 兜底全量重读的间隔：实测一轮 254 个模型约 60ms，2 秒一次等于面板开着时
        // 常驻约 3% 单核，还会逐模型 resolveModelInfo（个别渠道要打远端模型列表）。
        // 签名变化仍走 2 秒轮询立即刷新，灵敏度不变；这里只降"什么都没变也重读一遍"的兜底，
        // 它兜的是签名抓不到的变化（渠道改名、模型属性变化），那类变化本就不是秒级发生的。
        const FORCE_REFRESH_MS = 15_000
        let lastForceAt = Date.now()   // 面板启动时 refresh() 已全量读过一次
        const bump = () => {
          if (stopped || deleting) return
          if (PROBE && ++beat % 10 === 0) { const c = configSignature(); probe('beat cfg=' + (c ? c.split('\u0000').length : 'EMPTY') + ' prov') }
          const cfgSig = configSignature()
          if (cfgSig && lastCfgSig !== null && cfgSig !== lastCfgSig) {
            // 渠道顺序是我们自己刚调的：画面已经按新顺序更新过，只同步签名，不再全量重读
            if (Date.now() - orderChangedAt < 8000) {
              probe('bump cfg changed but self-reordered -> skip reload')
              lastCfgSig = cfgSig
              panelCfgSig = cfgSig
              return
            }
            probe('bump cfg changed -> refresh')
            lastCfgSig = cfgSig
            lastForceAt = Date.now()
            refresh()
            return
          }
          if (cfgSig) lastCfgSig = cfgSig
          // 引擎 provider 集合变化的检测已移除：本机引擎 0.2.2-rc.1 的 listProviders()
          // 恒返回空数组（failover 启动诊断跨 11 进程 377 样本实测），该分支永远进不去，
          // 留着只会让读代码的人误以为引擎侧变化能被秒级捕获。
          // 引擎侧变化（热重载等）由 15 秒兜底全量重读覆盖；配置侧变化仍走上面的签名秒级捕获。
          if (!testRun && Date.now() - lastForceAt >= FORCE_REFRESH_MS) {
            lastForceAt = Date.now()
            probe('bump force refresh')
            refresh()
          }
        }
        const disposers = []
        // 注意：绝不监听 llm/stream —— 它是 cordis waterfall 事件，任何不返回值的监听器
        // 都会把 stream() 的返回值吞成 undefined，导致所有模型调用失败。
        // 旧监听名 internal/plugin / internal/status / loader/volatile-update 在引擎里不存在
        // （全文检索零命中），属空挂；改用兄弟插件实测存在的 llm/adapters-updated。
        // 引擎启动时会为每个模型列表逐个广播，实测一轮几十次。原来每次直接 bump，
        // 启动期配置签名逐步变化会连着触发好几轮全量重读（254 个模型逐个 resolveModelInfo）。
        // 这里合并成一次：300ms 内的连续广播只跑最后一拍。
        let adaptersTimer = null
        for (const ev of ['llm/adapters-updated']) {
          try {
            disposers.push(ctx.on(ev, () => {
              probe('event ' + ev)
              if (adaptersTimer) return
              adaptersTimer = setTimeout(() => { adaptersTimer = null; try { bump() } catch {} }, 300)
              if (adaptersTimer.unref) adaptersTimer.unref()
            }))
          } catch {}
        }
        // 2 秒轮询：比对签名，让 dsh-go 里的渠道增删尽快反映到面板（全量兜底见 FORCE_REFRESH_MS）
        const timer = setInterval(() => { try { bump() } catch {} }, 2000)
        return () => {
          stopped = true
          clearInterval(timer)
          if (adaptersTimer) { clearTimeout(adaptersTimer); adaptersTimer = null }
          emitters.delete(scopeKey)
          panelOpen = emitters.size > 0
          if (panelRefresh === refresh) panelRefresh = null
          for (const d of disposers) { try { d?.() } catch {} }
        }
      },

      actions: {
        'open-models': () => ({ open: 'models' }),
        'goto-err': () => ({ open: 'panel:err' }),


        // 测试当前视图内所有模型的通断（并发 4，逐个回写结果）
        // 面板动作有 3 秒响应窗口：loadModels 要逐模型 resolveModelInfo，模型多时轻松超时，
        // App 报「模型管理没有响应」。这里同步返回（先用 rowsCache 立即出帧），
        // 重读引擎等慢活全部放后台，完成后再 pushAll 推帧。
        'test-visible': (s, event) => {
          const zh = !String(event.locale ?? '').startsWith('en')
          // 正在测试 → 再点即取消：标记 + 中断在途请求
          if (testRun) {
            testRun.cancelled = true
            try { testRun.controller?.abort() } catch {}
            testRun = null
            testResults.clear()
            testingKeys.clear()
            slowKeys.clear()
            deletedDuringTest.clear()
            trQueue.length = 0   // 取消后不再翻上一批的报错
            const out0 = buildData(rowsCache, event.locale)   // 用缓存立即出帧，结果已清空
            loadModels().then((r) => { rowsCache = r.rows; pushAll(event.locale, true) }).catch(() => {})
            return reply(zh ? '已取消测试' : 'Test cancelled', out0)
          }

          // 测试范围：永远只测一个渠道，不跨渠道。
          // 渠道框选了哪个就测哪个；没选（显示全部）时用当前会话正在用的渠道，
          // 再没有就取列表第一个。以前没筛选时会一次测全部 254 个模型——费额度、还慢。
          const testScopeProvider = (rows) => {
            if (currentProvider) return currentProvider
            const sel = currentSelection?.provider
            if (sel) return sel
            return orderedProviderIds(rows)[0] ?? ''
          }

          // 起测试队列：rows 用面板缓存（轮询保持最新），全程同步、不 await 慢活
          const beginTest = (rows, locale) => {
            const scopePid = testScopeProvider(rows)
            const rows2 = scopePid ? rows.filter((r) => r.providerId === scopePid) : rows
            if (rows2.length === 0) return { toast: zh ? '当前没有可测试的模型' : 'Nothing to test' }
            const run = { cancelled: false, controller: new AbortController() }
            testRun = run
            deletedDuringTest.clear()
            // 测试顺序 = 当前显示顺序（厂家聚合+型号排序后，每类全部模型），
            // 这样每个测完的红点都在可见列表里，支持边测边删
            const vb = getViewBase(rows, scopePid)
            const targets = []
            for (const cat of CATEGORIES) {
              const bucket = vb.groups[cat.key] ?? []
              for (const r of bucket) targets.push([r.providerId, r.model, r.cat])
            }
            if (targets.length === 0) { testRun = null; return { toast: zh ? '当前没有可测试的模型' : 'Nothing to test' } }
            testLocale = locale

            // 后台并发跑，遇到账户限流整体退避，避免整批全红
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
            const worker = async (queue, counter) => {
            while (queue.length > 0 && !run.cancelled) {
              // 全批暂停中：等它过去
              while (Date.now() < run.pauseUntil && !run.cancelled) await sleep(200)
              const next = queue.shift()
              if (!next) break
              const nk = `${next[0]}:${next[1]}`
              // 边测边删：这个模型测试开始后已被删掉，跳过，不白耗额度
              if (deletedDuringTest.has(nk)) continue
              // 不再 force：3 个 worker 同时完成时 force 会连推好几帧，超过桥的 4 Hz 上限，
              // 反而可能被判违规降级。统一走 400ms 节流，最终结果由收尾的 force 保证必达。
              testingKeys.add(nk); pushAll(locale)
              let t0 = Date.now()
              let res = await testModel(next[0], next[1], run, next[2])
              let dur = Date.now() - t0
              testingKeys.delete(nk)
              // 限流：退避重试 2 次；仍限流则整批暂停 10 秒，暂停后补试 1 次
              if (!res.cancelled && !res.ok && isRateLimited(res.error)) {
                for (let attempt = 0; attempt < 2 && !run.cancelled; attempt++) {
                  await sleep(1500 * (attempt + 1))
                  testingKeys.add(nk); pushAll(locale)
                  t0 = Date.now()
                  res = await testModel(next[0], next[1], run, next[2])
                  dur = Date.now() - t0
                  testingKeys.delete(nk)
                  if (res.ok || res.cancelled || !isRateLimited(res.error)) break
                }
                if (!res.ok && !res.cancelled && isRateLimited(res.error)) {
                  run.rateLimited = (run.rateLimited ?? 0) + 1
                  run.pauseUntil = Date.now() + 10000
                  await sleep(10000)
                  if (!run.cancelled) {
                    testingKeys.add(nk); pushAll(locale)
                    t0 = Date.now()
                    res = await testModel(next[0], next[1], run, next[2])
                    dur = Date.now() - t0
                    testingKeys.delete(nk)
                  }
                }
              }
              if (res.cancelled || run.cancelled) break
              if (res.ok) counter.ok++
              counter.done++
              // 失败项丢给后台翻译队列（不阻塞测试），译好会自己刷帧
              if (!res.ok && res.error) scheduleTranslate(nk, res.error, locale)
              pushAll(locale)   // 测完一个就推它的红点（走节流），支持边测边删
              // 间隔按上一轮耗时自适应：慢模型已经把接口压住了，不再额外空等拖长整批
              await sleep(dur > 600 ? 0 : Math.min(200, 600 - dur))
            }
          }
            const queue = [...targets]
            const counter = { ok: 0, done: 0 }
            // 并发 worker 数用常量，避免热门渠道把服务端打限流、整批 sleep(10s) 看着像卡死
            Promise.all(Array.from({ length: TEST_CONCURRENCY }, () => worker(queue, counter)))
              .then(() => {
                if (testRun === run) { testRun = null; deletedDuringTest.clear() }
                slowKeys.clear(); pushAll(locale, true)
              })
              .catch(() => { if (testRun === run) { testRun = null; deletedDuringTest.clear() }; slowKeys.clear(); pushAll(locale, true) })

            const scopeName = (() => {
              try {
                const hit = rows2.find((r) => r.providerId === scopePid)
                return hit?.provider ?? scopePid
              } catch { return scopePid }
            })()
            return reply(
              zh
                ? `${scopeName}：开始测试 ${targets.length} 个模型，再点一次可取消`
                : `${scopeName}: testing ${targets.length} model(s); tap again to cancel`,
              buildData(rows, locale),
            )
          }

          // 有缓存：同步起测（不碰引擎，绝不超过 3 秒窗口）；
          // 没缓存（刚开面板就读失败）：先出帧，后台重读完再起测
          if (rowsCache.length > 0) return beginTest(rowsCache, event.locale)
          loadModels().then((r) => {
            rowsCache = r.rows
            beginTest(r.rows, event.locale)
            pushAll(event.locale, true)
          }).catch(() => {})
          return reply(zh ? '正在读取模型列表…' : 'Loading models…', buildData(rowsCache, event.locale))
        },

        'toggle-delete': (s, event) => {
          deleteMode = !deleteMode
          selected.clear()
          const zh = !String(event.locale ?? '').startsWith('en')
          if (rowsCache.length === 0) loadModels().then((r) => { rowsCache = r.rows; pushAll(event.locale, true) }).catch(() => {})
          return reply(
            zh
              ? (deleteMode ? '已开启模型编辑，可勾选多个模型' : '已退出模型编辑')
              : (deleteMode ? 'Edit mode on' : 'Edit mode off'),
            buildData(rowsCache, event.locale),
          )
        },

        'filter-provider': (s, event) => {
          const args = event.value?.args ?? event.value ?? {}
          const provider = args.provider ?? ''
          currentProvider = typeof provider === 'string' ? provider : ''
          moveTarget = ''
          if (rowsCache.length === 0) loadModels().then((r) => { rowsCache = r.rows; pushAll(event.locale, true) }).catch(() => {})
          return patchEffects(buildData(rowsCache, event.locale))
        },

        // 勾选 / 取消勾选单个模型（同步返回 patch，点击即刻上屏，不再等引擎重扫）
        'toggle-select': (s, event) => {
          const args = event.value?.args ?? event.value ?? {}
          const key = args.key
          if (!key) return []
          if (selected.has(key)) selected.delete(key)
          else selected.add(key)
          if (rowsCache.length === 0) loadModels().then((r) => { rowsCache = r.rows; pushAll(event.locale, true) }).catch(() => {})
          return patchEffects(toggleSelectPatch(key, event.locale))
        },

        // 全选 / 取消全选（当前筛选范围内，同步返回，key 数组复用缓存）
        'select-all': (s, event) => {
          const rows = rowsCache
          const base = getViewBase(rows, currentProvider)
          const allKeys = base.keys
          const allChecked = allKeys.length > 0 &&
            selected.size >= allKeys.length &&
            allKeys.every((k) => selected.has(k))
          selected.clear()
          if (!allChecked) for (const k of allKeys) selected.add(k)
          if (rowsCache.length === 0) loadModels().then((r) => { rowsCache = r.rows; pushAll(event.locale, true) }).catch(() => {})
          return patchEffects(buildData(rows, event.locale))
        },

        // 取消选择：清空勾选的模型，不退出编辑模式
        'cancel-select': (s, event) => {
          selected.clear()
          return patchEffects(buildData(rowsCache, event.locale))
        },

        // 把面板里的模型集合与顺序整批写回配置，dsh-go 模型列表的数量和顺序一起对齐。
        // 写配置 + 引擎热重载 + 重读全表远超 3 秒窗口，必须走 pending，否则报「没有响应」。
        'sync-model-order': (s, event) => {
          const zh = !String(event.locale ?? '').startsWith('en')
          const pick = (a) => (zh ? a.zh : a.en)
          return {
            pending: { label: pick({ zh: '正在同步模型', en: 'Syncing' }), timeoutMs: 60_000 },
            result: async (signal) => {
              if (signal?.aborted) return { toast: pick({ zh: '同步已中止', en: 'Sync stopped' }) }
              let res
              try { res = await regroupModelsByFamily() } catch { res = { ok: false } }
              if (!res?.ok) return { toast: pick({ zh: '写入模型配置失败', en: 'Failed to write models' }) }
              try {
                const { rows } = await loadModels()
                rowsCache = rows
              } catch {}
              let msg
              if (res.changed > 0) {
                msg = zh
                  ? `已同步 ${res.changed} 个渠道（新增 ${res.added} / 删除 ${res.removed}）`
                  : `Synced ${res.changed} provider(s) (+${res.added} / -${res.removed})`
              } else {
                msg = pick({ zh: '模型已与配置一致', en: 'Models already in sync' })
              }
              if (res.skipped > 0) {
                msg += zh ? `，跳过 ${res.skipped} 个空渠道` : `, skipped ${res.skipped} empty`
              }
              if (res.inheritedSkipped > 0) {
                // 内置 / 继承渠道不由这个按钮管：它们的模型列表来自插件本身，写进个人配置只会变成过期副本
                msg += zh
                  ? `，${res.inheritedSkipped} 个内置渠道不写入`
                  : `, ${res.inheritedSkipped} inherited left alone`
              }
              if (res.changed > 0 && res.backupPath) {
                msg += zh ? '，已备份' : ', backed up'
              }
              return reply(msg, buildData(rowsCache, event.locale))
            },
          }
        },

        // 撤销上一次同步：从最近一份写前快照把丢掉的模型补回（只加不删）。同样走 pending。
        'restore-models': (s, event) => {
          const zh = !String(event.locale ?? '').startsWith('en')
          const pick = (a) => (zh ? a.zh : a.en)
          return {
            pending: { label: pick({ zh: '正在恢复模型', en: 'Restoring' }), timeoutMs: 60_000 },
            result: async (signal) => {
              if (signal?.aborted) return { toast: pick({ zh: '恢复已中止', en: 'Restore stopped' }) }
              let res
              try { res = await restoreLastBackup() } catch { res = { ok: false } }
              if (!res?.ok) {
                return { toast: pick({ zh: '没有可恢复的备份', en: 'No backup to restore' }) }
              }
              try {
                const { rows } = await loadModels()
                rowsCache = rows
              } catch {}
              return reply(
                zh
                  ? `已恢复 ${res.models} 个模型（${res.providers} 个渠道）`
                  : `Restored ${res.models} model(s) across ${res.providers}`,
                buildData(rowsCache, event.locale),
              )
            },
          }
        },

        // 渠道编辑开关：关闭时渠道行只用于筛选，开启后才出现勾选与排序入口
        'toggle-provider-edit': (s, event) => {
          providerEditMode = !providerEditMode
          if (!providerEditMode) { moveTarget = ''; providerSelected.clear() }
          const zh = !String(event.locale ?? '').startsWith('en')
          return reply(
            zh
              ? (providerEditMode ? '已开启渠道编辑，可勾选启停、调顺序' : '已关闭渠道编辑')
              : (providerEditMode ? 'Provider edit on' : 'Provider edit off'),
            buildData(rowsCache, event.locale),
          )
        },

        // 勾选 / 取消勾选一个渠道（编辑模式下点行）
        'toggle-provider-select': (s, event) => {
          const args = event.value?.args ?? event.value ?? {}
          const pid = args.provider
          if (!pid) return []
          if (providerSelected.has(pid)) providerSelected.delete(pid)
          else providerSelected.add(pid)
          return patchEffects(buildData(rowsCache, event.locale))
        },

        // 全选 / 取消全选（当前渠道列表范围）
        'provider-select-all': (s, event) => {
          const base = getViewBase(rowsCache, currentProvider)
          const ids = base.providerList.map((p) => p.id)
          const all = ids.length > 0 && ids.every((id) => providerSelected.has(id))
          providerSelected.clear()
          if (!all) for (const id of ids) providerSelected.add(id)
          return patchEffects(buildData(rowsCache, event.locale))
        },

        // 启用 / 禁用勾选的渠道：一个按钮，勾选的渠道全部已禁用时变成「启用」，否则「禁用」。
        // 只写 data/disabled-providers.json 并广播 llm/adapters-updated，
        // App 的「选择模型」弹窗立刻重取目录；配置与模型一条都不动，随时可勾回来。
        'set-provider-enabled': (s, event) => {
          const zh = !String(event.locale ?? '').startsWith('en')
          const pick = (a) => (zh ? a.zh : a.en)
          const ids = [...providerSelected]
          if (ids.length === 0) return { toast: pick({ zh: '请先勾选渠道', en: 'Select providers first' }) }
          const off = disabledSet()
          const selAllOff = ids.every((id) => off.has(id))
          const next = new Set(off)
          for (const id of ids) { if (selAllOff) next.delete(id); else next.add(id) }
          if (!saveDisabled(next)) {
            return { toast: pick({ zh: '写入渠道启停状态失败', en: 'Failed to save channel state' }) }
          }
          // 让下一次渲染按文件最新内容走（mtime 已变）
          disabledCache = { at: -2, sz: -1, set: new Set() }
          broadcastCatalogChanged()
          // 当前筛选的渠道被禁用：退回全部，避免面板停在一个弹窗里已经不存在的渠道
          if (currentProvider && next.has(currentProvider)) currentProvider = ''
          return reply(
            selAllOff
              ? pick({ zh: `已启用 ${ids.length} 个渠道`, en: `Enabled ${ids.length} provider(s)` })
              : pick({ zh: `已禁用 ${ids.length} 个渠道`, en: `Disabled ${ids.length} provider(s)` }),
            buildData(rowsCache, event.locale),
          )
        },

        // 「☰ 调整顺序」：对勾选的第一个可调序渠道展开上移/下移（再点一次收起）。
        // 行内不放图标后，调序入口统一走这里；没有勾选就提示先勾选。
        'begin-provider-sort': (s, event) => {
          const zh = !String(event.locale ?? '').startsWith('en')
          const pick = (a) => (zh ? a.zh : a.en)
          const base = getViewBase(rowsCache, currentProvider)
          const configIds = new Set(configProviderOrder())
          const movableIds = base.providerList.map((p) => p.id).filter((id) => configIds.has(id))
          const picked = movableIds.find((id) => providerSelected.has(id)) ?? ''
          if (!picked) {
            return {
              toast: movableIds.length === 0
                ? pick({ zh: '没有可调序的渠道', en: 'No reorderable provider' })
                : pick({ zh: '先勾选要移动的渠道', en: 'Select a provider first' }),
            }
          }
          moveTarget = moveTarget === picked ? '' : picked
          return patchEffects(buildData(rowsCache, event.locale))
        },

        // 渠道排序：上移/下移后重写 llm-pi-ai providers 键序（引擎渠道顺序即配置键序）
        // 不调整时顺序自动跟随 dsh-go 当前配置；调整后反过来让 dsh-go 一起变
        'provider-move': async (s, event) => {
          const zh = !String(event.locale ?? '').startsWith('en')
          const pick = (a) => (zh ? a.zh : a.en)
          // 列表行 action 的 args 就是 event.value；options 才是 { value }。两处都兼容
          const raw = event.value ?? {}
          const val = raw.dir ?? raw.value ?? raw.args?.dir ?? raw.args?.value
          const dir = val === 'up' ? -1 : val === 'down' ? 1 : 0
          const target = moveTarget
          if (!target || dir === 0) {
            moveTarget = ''
            return patchEffects(buildData(rowsCache, event.locale))
          }
          // 以配置键序为准（引擎不因纯换序重新注册，listProviders 顺序不可信）
          const ids = configProviderOrder()
          if (ids.length === 0) return { toast: pick({ zh: '读取渠道失败', en: 'Cannot read providers' }) }
          // 与「禁用渠道」一样作用于全部勾选渠道：把所有勾选渠道收拢成一个连续块，
          // 整体上移 / 下移一格（块内与未勾选渠道各自保持原相对顺序）；
          // moveTarget 只决定上移 / 下移菜单展开在哪一行。
          const sel = new Set(ids.filter((id) => providerSelected.has(id)))
          if (sel.size === 0) {
            moveTarget = ''
            return patchEffects(buildData(rowsCache, event.locale))
          }
          const picked = ids.filter((id) => sel.has(id))
          const rest = ids.filter((id) => !sel.has(id))
          const pos = new Map(ids.map((id, i) => [id, i]))
          const minIdx = Math.min(...picked.map((id) => pos.get(id)))
          const maxIdx = Math.max(...picked.map((id) => pos.get(id)))
          const before = dir < 0
            ? rest.filter((id) => pos.get(id) < minIdx).length - 1
            : rest.filter((id) => pos.get(id) <= maxIdx).length + 1
          if (before < 0 || before > rest.length) {
            moveTarget = ''
            return patchEffects(buildData(rowsCache, event.locale))
          }
          const next = [...rest.slice(0, before), ...picked, ...rest.slice(before)]
          // 防御：重排后必须是原渠道集合的一个排列，绝不写坏配置
          if (next.length !== ids.length ||
              [...next].sort().join('\u0000') !== [...ids].sort().join('\u0000')) {
            moveTarget = ''
            return patchEffects(buildData(rowsCache, event.locale))
          }
          // 直接做，不走 pending：写配置只有几十毫秒，重排是纯内存操作。
          // 以前这里挂 pending 是为了盖住「等 300ms + 全量重读 254 个模型」，那一步已经去掉了。
          // 菜单保持展开：位置不合适可以继续点上移/下移，不用再点一次三条杠（moveTarget 不清空）
          // 面板动作有 3 秒响应窗口：写配置正常几十毫秒，但加一道兜底，
          // 万一磁盘卡住也不会让 App 报「模型管理没有响应」。
          const write = reorderProviders(next)
          let ok = true
          try {
            ok = await Promise.race([write, new Promise((r) => setTimeout(() => r(false), 2500))])
          } catch { ok = false }
          if (!ok) {
            // 超时不等于失败：写盘可能仍在途。后台等真实结果，落地后按结果重排缓存并推帧，
            // 绝不谎报「保存失败」把一个可能成功的写入判死，也不让面板顺序与配置脱节。
            write.then((w) => {
              if (!w) return
              rowsCache = reorderRowsByProviders(rowsCache, next)
              orderChangedAt = Date.now()
              pushAll(event.locale, true)
            }).catch(() => {})
            return { toast: pick({ zh: '保存较慢，正在后台写入', en: 'Saving in background' }) }
          }
          // 移动渠道只改顺序、不改模型集合，所以按新键序原地重排缓存即可
          rowsCache = reorderRowsByProviders(rowsCache, next)
          // 告诉轮询：这次签名变化是我们自己改的，别再来一遍全量重读
          orderChangedAt = Date.now()
          return reply(pick({ zh: '渠道顺序已调整', en: 'Provider order updated' }), buildData(rowsCache, event.locale))
        },
        // 删除是慢活（写配置 + 引擎热重载），放进 pending.result，避开 3 秒响应窗口
        'confirm-delete': async (s, event) => {
          const zh = !String(event.locale ?? '').startsWith('en')
          const pick = (a) => (zh ? a.zh : a.en)
          if (selected.size === 0) return { toast: zh ? '请先勾选要删除的模型' : 'Select models first' }
          // 快照勾选并立即清空，等待期间再点也不会重复删
          const keys = [...selected]
          selected.clear()
          return {
            pending: { label: zh ? '正在删除模型' : 'Deleting', timeoutMs: 60_000 },
            result: async (signal) => {
              // 删除期间暂停轮询 / 事件刷新：它们会和配置写入抢 profile 锁，进而报“插件未激活”
              deleting = true
              let ok = 0
              let errMsg = ''
              try {
                if (!signal?.aborted) {
                  const res = await deleteModels(keys)
                  ok = res.ok
                  if (res.ok === 0) errMsg = res.reason
                  // 测试进行中：记下已删的 key，队列取到时跳过，避免边测边删白测
                  if (testRun && ok > 0) for (const k of keys) deletedDuringTest.add(k)
                }
              } catch (err) {
                errMsg = (err?.message ?? String(err)).slice(0, 40)
              } finally {
                deleting = false
              }
              // 删后只读一次：既判定当前模型是否还在，也用于刷新面板
              const { rows } = await loadModels()
              rowsCache = rows
              if (currentSelection) {
                const alive = rows.some((r) => r.providerId === currentSelection.provider && r.model === currentSelection.model)
                if (!alive) currentSelection = null
              }
              return reply(
                signal?.aborted
                  ? pick({ zh: '删除已中止', en: 'Deletion stopped' })
                  : errMsg
                    ? pick({ zh: `已删除 ${ok} 个，失败：${errMsg}`, en: `Deleted ${ok}, failed: ${errMsg}` })
                    : pick({ zh: `已删除 ${ok} 个模型`, en: `Deleted ${ok} model(s)` }),
                buildData(rows, event.locale),
              )
            },
          }
        },

        select: async (s, event) => {
          const args = event.value?.args ?? event.value ?? {}
          const provider = args.provider
          const model = args.model
          if (!provider || !model) return { toast: '缺少模型信息' }
          const zh = !String(event.locale ?? '').startsWith('en')
          const pick = (a) => (zh ? a.zh : a.en)
          try {
            // 新对话还没有会话：改设默认模型，新建的对话就用它
            if (!s.sessionId) {
              const defaults = ctx.get('agentDefaultModel')
              if (!defaults?.saveSelection) {
                return { toast: pick({ zh: '切换模型服务不可用', en: 'Model switch unavailable' }) }
              }
              await defaults.saveSelection({ provider, model })
              currentSelection = { provider, model }
              if (!currentProvider) currentProvider = provider
              const out0 = await patchNow(event.locale)
              return reply(pick({ zh: `已设为默认模型 ${model}`, en: `Default model set to ${model}` }),
                out0.length > 0 ? out0[0].data : null)
            }
            if (sessionController?.selectModel) {
              await sessionController.selectModel({ sessionId: s.sessionId, provider, model })
            } else if (sessionRemote?.selectModel) {
              await sessionRemote.selectModel({ sessionId: s.sessionId, provider, model })
            } else {
              return { toast: pick({ zh: '切换模型服务不可用', en: 'Model switch unavailable' }) }
            }
            currentSelection = { provider, model }
            if (!currentProvider) currentProvider = provider
            const out1 = await patchNow(event.locale)
            return reply(pick({ zh: `已切换到 ${model}`, en: `Switched to ${model}` }),
              out1.length > 0 ? out1[0].data : null)
          } catch (err) {
            const msg = (err?.message ?? String(err)).slice(0, 40)
            return { toast: pick({ zh: `切换失败：${msg}`, en: `Switch failed: ${msg}` }) }
          }
        },
      },
    })

    // 通过引擎配置服务批量删除模型：整批只写一次配置
    // 逐条删除时每次 edit 都要走「文件锁 + 写盘 + Loader 全量热重载」，27 条就是 27 次重载，
    // 期间 fiber 反复重建，edit 会抛“配置插件已不活跃”，表现就是卡死 + 部分失败。
    async function deleteModels(keys) {
      if (!configEditor?.edit) throw new Error('配置服务不可用')
      const entry = findLlmEntry()
      if (!entry) throw new Error('找不到模型渠道配置')
      /**
       * **删除前先落一份写前快照**（2026-12-09 补）。
       *
       * 这是面板上**唯一的破坏性操作**：勾选一批模型点删除，配置里对应条目
       * 当场消失。而「撤销」只覆盖同步（`restoreLastBackup` 读的是同步写的
       * `model-sync-*.json`），删除过去**没有任何备份** —— 误删之后唯一的路
       * 是手工改配置文件，还未必记得原来那条带什么 `compat` / `input` / `name`。
       *
       * 同步那侧早就备份了（同样的 `backupProviders()`），删除却漏了。
       * 现在删前也写一份，文件名同为 `model-sync-<ts>.json`，
       * 因此既有的 `tools/restore-models.py` 与「撤销同步」都能直接用它回滚。
       *
       * 备份失败不阻断删除（备份是额外保险，不是前置条件），只记一笔。
       */
      let backupPath = ''
      try {
        backupPath = await backupProviders()
        if (backupPath === '') probe('deleteModels: 写前快照为空（配置无可备份内容），继续删除')
      } catch (error) {
        probe('deleteModels: 写前快照失败，继续删除 ' + String(error?.message ?? error).slice(0, 80))
      }
      const byProvider = new Map()
      for (const key of keys) {
        const sep = key.indexOf(':')
        if (sep <= 0) continue
        const providerId = key.slice(0, sep)
        const modelId = key.slice(sep + 1)
        if (!byProvider.has(providerId)) byProvider.set(providerId, new Set())
        byProvider.get(providerId).add(modelId)
      }
      if (byProvider.size === 0) return { ok: 0, reason: '勾选内容无效' }
      let removed = 0
      let firstErr = ''
      await configEditor.edit(entry, (current, inherited) => {
        const curProviders = (current?.providers) ? { ...current.providers } : {}
        const inhProviders = (inherited?.providers) ? { ...inherited.providers } : {}
        for (const [providerId, want] of byProvider) {
          // 1. 当前配置里没有，看继承配置里有没有（常见于系统内置渠道）
          if (!curProviders[providerId]) {
            const inh = inhProviders[providerId]
            if (inh && Array.isArray(inh.models)) {
              // 把继承模型提升到本地覆盖层，再过滤掉要删的
              const baseModels = inh.models.map(m => (typeof m === 'string' ? { id: m } : m ? { ...m } : null)).filter(Boolean)
              const kept = []
              for (const m of baseModels) {
                if (want.has(m.id)) { removed++; continue }
                kept.push(m)
              }
              curProviders[providerId] = { ...inh, models: kept }
            } else {
              // 两边都没有，说明该模型可能来自引擎硬编码或其他配置项，跳过不报错
              if (!firstErr) firstErr = `渠道 ${providerId} 无本地配置`
            }
            continue
          }
          // 2. 当前配置里有，直接过滤
          const provider = curProviders[providerId]
          if (!Array.isArray(provider.models)) {
            if (!firstErr) firstErr = `渠道 ${providerId} 模型列表无效`
            continue
          }
          const kept = []
          for (const m of provider.models) {
            const id = typeof m === 'string' ? m : m?.id
            if (want.has(id)) { removed++; continue }
            kept.push(m)
          }
          curProviders[providerId] = { ...provider, models: kept }
        }
        return { ...current, providers: curProviders }
      })
      if (removed === 0 && firstErr) return { ok: 0, reason: firstErr }
      return { ok: removed } // 哪怕有部分渠道跳过，只要删了模型就报成功
    }

    // 把面板里每个渠道的模型集合与顺序整批写回配置。
    // dsh-go 的模型列表读的就是这份 models 数组，所以写完即时同步、不用重启。
    // 规则：配置里已有的模型对象原样复用（保留 compat/input/name 等字段），
    //       面板有而配置没有的补一条 { id, name }，配置有而面板没有的删掉；
    //       面板里一行都没有的渠道整条跳过，绝不自动清空。
    // 写前快照：落到持久目录（/tmp 会被清），保留最近 10 份，供 tools/restore-models.py 回滚
    async function backupProviders() {
      try {
        const { writeFileSync, mkdirSync, readdirSync, rmSync } = await import('node:fs')
        const { join } = await import('node:path')
        const row = findLlmConfigRow()
        const src = (row?.override?.providers && Object.keys(row.override.providers).length > 0)
          ? row.override.providers
          : (row?.inherited?.providers ?? null)
        if (!src) return ''
        const dir = backupDir()
        mkdirSync(dir, { recursive: true })
        const p = join(dir, `model-sync-${Date.now()}.json`)
        writeFileSync(p, JSON.stringify(src, null, 2))
        // 只留最近 10 份
        const old = readdirSync(dir)
          .filter((f) => /^model-sync-\d+\.json$/.test(f))
          .sort((a, b) => Number(b.slice(11, -5)) - Number(a.slice(11, -5)))
        for (const f of old.slice(10)) { try { rmSync(join(dir, f)) } catch {} }
        return p
      } catch { return '' }
    }

    // 面板里某个渠道的显示顺序（与 getViewBase 同规则，但不碰任何视图缓存）
    function panelOrder(rows, providerId) {
      const out = []
      const mine = rows.filter((r) => r.providerId === providerId)
      for (const cat of CATEGORIES) {
        const bucket = mine.filter((r) => r.cat === cat.key)
        if (bucket.length === 0) continue
        const famOrder = []
        const famMap = new Map()
        for (const r of bucket) {
          const fam = modelFamily(r)
          if (!famMap.has(fam)) { famMap.set(fam, []); famOrder.push(fam) }
          famMap.get(fam).push(r)
        }
        for (const fam of famOrder) {
          out.push(...famMap.get(fam).slice().sort((a, b) => naturalCompare(sortName(a), sortName(b))))
        }
      }
      return out
    }

    async function syncModelsToPanel(rows) {
      const empty = { ok: false, changed: 0, added: 0, removed: 0, skipped: 0 }
      if (!configEditor?.edit) return empty
      const entry = findLlmEntry()
      if (!entry) return empty
      // 面板顺序：按 providerId 收集，顺序与面板显示一致
      const providers = []
      const seenPid = new Set()
      for (const r of rows) {
        if (seenPid.has(r.providerId)) continue
        seenPid.add(r.providerId)
        providers.push(r.providerId)
      }
      const panel = new Map()
      for (const pid of providers) {
        panel.set(pid, panelOrder(rows, pid).map((r) => ({ id: r.model, title: r.title })))
      }
      // 面板里没有行的渠道 = 引擎这次没列出来（读失败/凭据缺失）：整条跳过，绝不写空数组。
      // 只统计配置里本来有模型的渠道，避免把「本来就是空渠道」算成跳过。
      const cfgAll = configProviders() ?? {}
      let skipped = 0
      for (const [pid, prof] of Object.entries(cfgAll)) {
        const hasCfg = Array.isArray(prof?.models) && prof.models.length > 0
        const shown = panel.get(pid)
        if (hasCfg && (!shown || shown.length === 0)) skipped++
      }
      for (const pid of panel.keys()) if (panel.get(pid).length === 0) panel.delete(pid)
      if (panel.size === 0) {
        // 一条都读不到：直接返回，不写配置
        return { ok: true, changed: 0, added: 0, removed: 0, skipped, backupPath: '' }
      }
      let changed = 0
      let added = 0
      let removed = 0
      let inheritedSkipped = 0
      const backupPath = await backupProviders()
      try {
        await configEditor.edit(entry, (current, inherited) => {
          const cur = current?.providers ? { ...current.providers } : {}
          const inh = inherited?.providers ? { ...inherited.providers } : {}
          const out = { ...cur }
          changed = 0; added = 0; removed = 0
          inheritedSkipped = 0
          for (const [pid, want] of panel) {
            // 只在「本地覆盖层里本来就有这个渠道」时才写。
            // 以前写成 cur[pid] ?? inh[pid]，会把引擎内置 / 上级配置里的渠道整条复制进用户自己的
            // cordis.patch.yml；之后引擎升级内置定义，这份旧副本会一直压着新的，且没人会想到是同步按钮干的。
            const base = cur[pid]
            if (!base) {
              if (inh[pid]) inheritedSkipped++
              continue
            }
            // 面板一行都没有：整渠道跳过，避免读渠道失败时把模型全删了
            if (want.length === 0) { skipped++; continue }
            const oldModels = Array.isArray(base.models) ? base.models : []
            const byId = new Map()
            for (const m of oldModels) {
              const id = typeof m === 'string' ? m : m?.id
              if (id && !byId.has(id)) byId.set(id, m)
            }
            const nextModels = []
            const used = new Set()
            for (const w of want) {
              const hit = byId.get(w.id)
              if (hit !== undefined) { nextModels.push(hit); used.add(w.id); continue }
              nextModels.push({ id: w.id, name: w.title })
            }
            for (const id of byId.keys()) if (!used.has(id)) removed++
            added += nextModels.length - used.size
            const before = oldModels.map((m) => (typeof m === 'string' ? m : m?.id)).join('\u0000')
            const after = nextModels.map((m) => (typeof m === 'string' ? m : m?.id)).join('\u0000')
            if (before === after) continue
            out[pid] = { ...base, models: nextModels }
            changed++
          }
          if (changed === 0) return current
          return { ...current, providers: out }
        })
      } catch (e) {
        // 写失败：这份快照就是唯一的现场，留着
        probe('syncModelsToPanel failed: ' + String(e && e.message || e).slice(0, 80))
        return { ...empty, backupPath }
      }
      // 一次都没改：写前快照没有意义，删掉，免得「撤销同步」恢复出等同现状的空操作
      if (changed === 0 && backupPath) {
        try { const { rmSync } = await import('node:fs'); rmSync(backupPath, { force: true }) } catch {}
        return { ok: true, changed: 0, added: 0, removed: 0, skipped, inheritedSkipped, backupPath: '' }
      }
      return { ok: true, changed, added, removed, skipped, inheritedSkipped, backupPath }
    }

    // 撤销上一次同步：读最近一份写前快照，只把丢掉的模型按原位置补回，不动其它字段、不删任何东西。
    // 返回 { ok, providers, models } 供 toast 报数。
    async function restoreLastBackup() {
      const none = { ok: false, providers: 0, models: 0 }
      if (!configEditor?.edit) return none
      let snap = null
      try {
        const { readdirSync, readFileSync } = await import('node:fs')
        const { join } = await import('node:path')
        const dir = backupDir()
        const files = readdirSync(dir)
          .filter((f) => /^model-sync-\d+\.json$/.test(f))
          .sort((a, b) => Number(b.slice(11, -5)) - Number(a.slice(11, -5)))
        if (files.length === 0) return none
        snap = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'))
      } catch { return none }
      if (!snap || typeof snap !== 'object') return none
      const entry = findLlmEntry()
      if (!entry) return none
      let providers = 0
      let models = 0
      try {
        await configEditor.edit(entry, (current, inherited) => {
          const cur = current?.providers ? { ...current.providers } : {}
          const out = { ...cur }
          providers = 0
          models = 0
          for (const [pid, prof] of Object.entries(snap)) {
            // 只写本地覆盖层里已有的渠道（与同步侧同规则）：快照里的继承/内置渠道
            // 若写入本地，会变成永久压住引擎最新定义的过期副本，恢复按钮不能重蹈覆辙
            const base = cur[pid]
            if (!base || !prof || typeof prof !== 'object') continue
            const old = Array.isArray(prof.models) ? prof.models : []
            if (old.length === 0) continue
            const now = Array.isArray(base.models) ? base.models : []
            const have = new Set(now.map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean))
            // 备份顺序为准：快照里有、当前没有的插回去，当前多出来的保持原样追加在末尾
            const next = []
            let add = 0
            for (const m of old) {
              const id = typeof m === 'string' ? m : m?.id
              if (!id) continue
              next.push(m)
              if (!have.has(id)) add++
              have.add(id)
            }
            for (const m of now) {
              const id = typeof m === 'string' ? m : m?.id
              if (id && !next.some((x) => (typeof x === 'string' ? x : x?.id) === id)) next.push(m)
            }
            if (add === 0) continue
            out[pid] = { ...base, models: next }
            providers++
            models += add
          }
          if (providers === 0) return current
          return { ...current, providers: out }
        })
      } catch { return none }
      return { ok: providers > 0, providers, models }
    }

    // 保留旧名兼容：历史上只做重排，现在等同于按面板全量对齐
    async function regroupModelsByFamily() {
      const { rows } = await loadModels()
      return syncModelsToPanel(rows)
    }

    // 重排渠道顺序：按传入的 provider id 顺序重建 providers 对象（键序 = 引擎渠道顺序）
    async function reorderProviders(order) {
      if (!configEditor?.edit) throw new Error('配置服务不可用')
      const entry = findLlmEntry()
      if (!entry) return false
      try {
        await configEditor.edit(entry, (current, inherited) => {
          const cur = (current?.providers) ? { ...current.providers } : {}
          const next = {}
          const seen = new Set()
          // 只重排本地覆盖层里已有的渠道：继承 / 内置渠道一旦被复制进这里，
          // 就成了永久压住引擎最新定义的过期副本（同步模型以前就踩过这个坑）。
          for (const id of order) {
            if (seen.has(id) || cur[id] === undefined) continue
            next[id] = cur[id]
            seen.add(id)
          }
          // 补漏：顺序里没提到但配置里实际存在的渠道，追加在末尾，避免丢渠道
          for (const id of Object.keys(cur)) {
            if (!seen.has(id)) { next[id] = cur[id]; seen.add(id) }
          }
          // 免重启关键：引擎判断"是否需要重新注册渠道"的字段是按名字排序后比较的，
          // 纯换序会被判成没变化、不重新注册，dsh-go 界面就一直停在旧顺序。
          // 办法是给第一个渠道的 displayName 交替增减一个零宽字符，让它判定有变化。
          // 两个必须遵守的点：
          //   1) 写之前先把所有渠道里的零宽字符清干净 —— 否则每换一次序就在新渠道上再挂一个，
          //      渠道名会越攒越多不可见字符，最后在别处显示成乱码；
          //   2) displayName 缺失时不要拿 id 顶上去硬写，那等于凭空给渠道改名。
          let firstId = ''
          for (const id of Object.keys(next)) {
            const prof = next[id]
            if (!prof || typeof prof !== 'object') continue
            if (typeof prof.displayName !== 'string' || !prof.displayName.includes('\u200b')) continue
            next[id] = { ...prof, displayName: prof.displayName.replace(/\u200b/g, '') }
          }
          for (const id of Object.keys(next)) {
            const prof = next[id]
            if (prof && typeof prof === 'object' && typeof prof.displayName === 'string' && prof.displayName.length > 0) {
              firstId = id
              break
            }
          }
          if (firstId) {
            const prof = { ...next[firstId] }
            const cur2 = prof.displayName
            prof.displayName = cur2.endsWith('\u200b') ? cur2.slice(0, -1) : cur2 + '\u200b'
            next[firstId] = prof
          }
          return { ...current, providers: next }
        })
        return true
      } catch {
        return false
      }
    }

    // 渠道启用/禁用：挂上「选择模型」弹窗的目录过滤。
    // sessionController 可能比本插件晚就绪，所以现在挂一次、服务就绪再挂一次（幂等）。
    installCatalogFilter()
    try { ctx.inject(['sessionController'], () => { installCatalogFilter() }) } catch {}
    try { ctx.inject(['modelController'], () => { installCatalogFilter() }) } catch {}
    probe('model-organizer ready: disabled=' + [...disabledSet()].join(',') )
    // 首次广播不能省：App 端目录是缓存的，引擎刚启动时要让它按最新状态重取一次
    try { broadcastCatalogChanged() } catch {}
  })
}
