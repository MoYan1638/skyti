/**
 * SkyTi API — 自建轻量后端（零依赖）
 * 数据存储：/var/lib/skyti/results.json（JSON 数组，按 ts 定位）
 * 动作：
 *   POST { action: "report",   code, cn, levels, v, ts, uid, feedback, detail }
 *   POST { action: "feedback", ts, feedback }        // 按时间戳回填意见反馈
 *   POST { action: "delete",   key, ts | tsList }    // 删除单条/多条（看板用，需 key）
 *   GET  ?action=summary[&ch]                         // 公开聚合 {total, counts, minSample}（缺省全渠道汇总，ch 可切片）
 *   GET  ?action=stats                                // 拉全部数据（看板用，需 key）
 *   GET  ?action=my&uid=xxx                           // 按匿名 uid 查「本人历史」（前端旅行记录在换设备/清缓存后恢复用）
 *   POST { action: "link", from, to }                 // 把 from 名下的记录过户到 to（老域名迁移用：uid 换了但历史要留住）
 *   POST { action: "login",  code, uid }              // 抖音账号标识收集：tt.login 凭证换 openid（需 DOUYIN_APP_SECRET），与匿名 uid 绑定
 *   GET  ?action=channels[&key]                       // 渠道注册表列表（公开只回启用渠道；带 admin key 回全部）
 *   GET  ?action=channel_config&ch=xxx                // 渠道生效配置（全局+渠道合并，客户端本地兜底）
 *   POST { action: "channel", key, channelKey, ... }  // 渠道注册/配置 upsert（需 admin key）
 *   POST { action: "analysis", platform, code, cn, v, levels }  // AI 实时解读（开关在渠道 ext.ai，结果按 key 缓存）
 * 渠道（=记录上的 platform 字段）注册表：/var/lib/skyti/channels.json —— 渠道白名单与渠道配置的唯一事实源。
 * 统计口径铁律：对外真实数据 = 全渠道汇总（web+抖音合计，不含 fbOnly）；对内查询/删除/配置按渠道切片。
 */
const http = require('http')
const https = require('https')
const fs = require('fs')
const path = require('path')

const PORT = Number(process.env.SKYTI_PORT) || 8788
const DATA_DIR = process.env.SKYTI_DATA_DIR || '/var/lib/skyti'
const DATA_FILE = path.join(DATA_DIR, 'results.json')
const MAX_RECORDS = 500000
// 看板访问密钥（stats/delete/channel 等管理动作需携带）
// 安全加固：不再提供弱默认值，未设 SKYTI_KEY 环境变量时启动随机密钥并打印到日志
const crypto = require('crypto')
const ADMIN_KEY = process.env.SKYTI_KEY || ('skyti-' + crypto.randomBytes(16).toString('hex'))
if (!process.env.SKYTI_KEY) console.error('[SECURITY] SKYTI_KEY 未设置，本次启动使用随机密钥（重启后失效）：' + ADMIN_KEY)
// 防暴力破解：连续失败 5 次锁定 10 分钟（内存级，重启清零）
const authFails = new Map()
const AUTH_LOCK_MS = 10 * 60 * 1000
const AUTH_MAX_FAILS = 5
function authLocked(ip) {
  const e = authFails.get(ip)
  return !!(e && e.lockedUntil && Date.now() < e.lockedUntil)
}
function authFail(ip) {
  const e = authFails.get(ip) || { count: 0, lockedUntil: 0 }
  e.count++
  if (e.count >= AUTH_MAX_FAILS) { e.lockedUntil = Date.now() + AUTH_LOCK_MS; e.count = 0 }
  authFails.set(ip, e)
}
function authOK(ip) { authFails.delete(ip) }
// 恒定时间比较，防时序侧信道
function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8'); const bb = Buffer.from(String(b || ''), 'utf8')
  if (ba.length !== bb.length) { crypto.timingSafeEqual(Buffer.alloc(32), Buffer.alloc(32)); return false }
  return crypto.timingSafeEqual(ba, bb)
}
// 抖音小程序 AppID + 换 openid 用的应用密钥（密钥只放环境变量，不进代码库）
const DOUYIN_APPID = process.env.DOUYIN_APPID || 'tt84d7f26a1aa9a10401'
const DOUYIN_SECRET = process.env.DOUYIN_APP_SECRET || ''
// 账号绑定存储：{uid, openid, code, at} 列表（独立于 results.json，不进任何统计）
const LOGINS_FILE = path.join(DATA_DIR, 'logins.json')
const MAX_LOGINS = 50000

// ===== AI 实时解读（action=analysis）=====
// 模型密钥只放环境变量（systemd override），不进代码库；端内永远拿不到 key。
// 请求只带人格码/名称/版本/等级串，不带 uid、不带答题明细；结果按 key 缓存，同结果不重复花钱。
const AI_BASE_URL = process.env.AI_BASE_URL || 'https://d.aiomg.cc/v1'
const AI_API_KEY = process.env.AI_API_KEY || ''
const AI_MODEL = process.env.AI_MODEL || 'deepseek-v4.1-flash'
const AI_TIMEOUT_MS = Math.max(3000, Number(process.env.AI_TIMEOUT_MS) || 25000)
const AI_PROMPT_VERSION = 'p1'
const AI_PROMPT_VERSION_ANNUAL = 'annual-p2'
const AI_CACHE_FILE = path.join(DATA_DIR, 'ai-cache.json')
const AI_CACHE_MAX = 2000
// 每 IP 每分钟最多 10 次，防刷量
const AI_RATE_WINDOW_MS = 60 * 1000
const AI_RATE_MAX = 10
const aiRate = new Map()
function aiRateOk(ip) {
  const now = Date.now()
  const e = aiRate.get(ip) || { at: now, n: 0 }
  if (now - e.at > AI_RATE_WINDOW_MS) { e.at = now; e.n = 0 }
  e.n++
  aiRate.set(ip, e)
  return e.n <= AI_RATE_MAX
}
// 15 维展示名（与客户端 DIM_ORDER 顺序一致，供模型理解等级串）
const AI_DIM_NAMES = ['光之自信', '内心清晰', '光之追求', '羁绊安全', '情感投入', '边界独处', '社交主动', '包容耐心', '攀比竞争', '探索冒险', '目标规划', '效率过程', '主动社交', '社交广度', '给予分享']
// 内容红线：命中任一词直接判不合格，客户端走离线兜底（不做诊断、不预测命运）
const AI_BANNED = ['诊断', '治疗', '抑郁', '自杀', '命中注定', '注定会', '保证你']
function aiLoadCache() {
  try {
    const j = JSON.parse(fs.readFileSync(AI_CACHE_FILE, 'utf8'))
    return (j && typeof j === 'object' && !Array.isArray(j)) ? j : {}
  } catch (e) { return {} }
}
function aiSaveCache(c) {
  const tmp = AI_CACHE_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(c), 'utf8')
  fs.renameSync(tmp, AI_CACHE_FILE)
}
// 从模型输出提取 JSON、校验结构、截断长度、替换商标词、过内容红线
function aiParseCopy(content, keepBrand) {
  let s = String(content || '').trim()
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fence) s = fence[1].trim()
  const m = s.match(/\{[\s\S]*\}/)
  if (!m) return null
  let j
  try { j = JSON.parse(m[0]) } catch (e) { return null }
  if (!j || typeof j !== 'object') return null
  const allText = JSON.stringify(j)
  for (const b of AI_BANNED) if (allText.indexOf(b) >= 0) return null
  const clean = keepBrand
    ? (x) => String(x == null ? '' : x).trim()
    : (x) => String(x == null ? '' : x).replace(/光遇/g, '天空').trim()
  const arr = (x, maxN, maxLen) => (Array.isArray(x) ? x : []).map(t => clean(t).slice(0, maxLen)).filter(Boolean).slice(0, maxN)
  const copy = {
    summary: clean(j.summary).slice(0, 200),
    strengths: arr(j.strengths, 3, 60),
    blindspots: arr(j.blindspots, 2, 60),
    advice: arr(j.advice, 3, 80),
    dimensions: clean(j.dimensions).slice(0, 200)
  }
  if (!copy.summary) return null
  return copy
}
function aiChat(code, cn, v, levels, cb) {
  const lv = { L: '低', M: '中', H: '高' }
  const dims = AI_DIM_NAMES.map((n, i) => n + '=' + (lv[levels[i]] || '中')).join('，')
  const isAnnual = v === 'annual'
  const sys = isAnnual
    ? '你是「光遇年度总结报告」的撰写助手。用户拿到的是一个「年度称号」（这一年状态的年度化称呼，不是固定人格），以及 15 个维度的年度等级；请据此写一份温暖具体的年度总结，只输出 JSON，不要输出任何其他文字，不要用代码块包裹。'
      + 'JSON 字段：summary（80到120字年度总述）、strengths（2到3条「这一年的高光」，每条24字内）、blindspots（2条「可以心疼自己的地方」，每条24字内）、advice（2到3条「给明年的小建议」，每条30字内）、dimensions（80字内的五维年度解读）。'
      + '要求：语气温暖，像朋友聊天；通篇讲「这一年」，是在回看过去一年，不要把称号写成人一辈子不变的性格标签或命定的类型；可以用「光遇」「光之子」「旅人」「天空王国」这些说法；不做心理诊断，不预测命运，不做恋爱承诺；不要编造用户没有提到的具体数字。'
    : '你是「SkyTi 天空人格测试」的解读师。根据用户的人格结果写结构化解读，只输出 JSON，不要输出任何其他文字，不要用代码块包裹。'
      + 'JSON 字段：summary（60到90字总述）、strengths（2到3条优势，每条20字内）、blindspots（2条盲区，每条20字内）、advice（2到3条建议，每条25字内）、dimensions（80字内的五维倾向解读）。'
      + '要求：语气温暖，像朋友聊天；不做心理诊断，不预测命运，不做恋爱承诺；不出现任何游戏名称或商标词。'
  const user = '测试版本：' + v + '\n人格码：' + code + '\n人格名：' + (cn || code) + '\n维度等级：' + dims + '\n请输出 JSON。'
  const payload = JSON.stringify({
    model: AI_MODEL,
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    max_tokens: 3000,
    temperature: 0.7
  })
  const u = new URL(AI_BASE_URL + '/chat/completions')
  let done = false
  const finish = (err, copy) => { if (!done) { done = true; cb(err, copy) } }
  const req = https.request({
    hostname: u.hostname, port: u.port || 443, path: u.pathname,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + AI_API_KEY,
      'Content-Length': Buffer.byteLength(payload)
    },
    timeout: AI_TIMEOUT_MS
  }, (r) => {
    let body = ''
    r.on('data', c => { body += c; if (body.length > 65536) req.destroy() })
    r.on('end', () => {
      if (r.statusCode !== 200) return finish('ai_upstream_' + (r.statusCode || 0))
      let content = ''
      try {
        const j = JSON.parse(body)
        content = ((((j.choices || [])[0] || {}).message) || {}).content || ''
      } catch (e) { return finish('ai_bad_response') }
      const copy = aiParseCopy(content, isAnnual)
      if (!copy) return finish('ai_bad_content')
      finish(null, copy)
    })
  })
  req.on('timeout', () => { req.destroy(); finish('ai_timeout') })
  req.on('error', () => finish('ai_network'))
  req.write(payload)
  req.end()
}
// 渠道注册表：渠道 key 白名单 + 全局/渠道配置的唯一事实源（记录上的 platform 字段即渠道 key）
const CHANNELS_FILE = path.join(DATA_DIR, 'channels.json')
const DEFAULT_CHANNELS = {
  schema: 2,
  settings: { minSample: 300 },   // 全渠道样本阈值：真实稀有度切换判定（全渠道汇总口径，不分渠道）
  channels: {
    web:         { name: '网页端',     enabled: true, reportEnabled: true, order: 1, ext: {} },
    douyin_card: { name: '抖音兴趣卡', enabled: true, reportEnabled: true, order: 2, ext: { inSummary: false, versionEnabled: { demo: true, standard: true, pro: true }, ai: { enabled: true, mode: 'live' } } },
    douyin_suiguang: { name: '光遇年度总结报告', enabled: true, reportEnabled: true, order: 3, ext: { inSummary: false, ai: { enabled: true, mode: 'live' } } }
  }
}

function loadChannels() {
  try {
    const j = JSON.parse(fs.readFileSync(CHANNELS_FILE, 'utf8'))
    if (j && typeof j === 'object' && j.channels && typeof j.channels === 'object' && !Array.isArray(j.channels)) {
      return { schema: 2, settings: Object.assign({}, DEFAULT_CHANNELS.settings, j.settings || {}), channels: j.channels }
    }
  } catch (e) {}
  return JSON.parse(JSON.stringify(DEFAULT_CHANNELS))
}

function saveChannels(reg) {
  const tmp = CHANNELS_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(reg), 'utf8')
  fs.renameSync(tmp, CHANNELS_FILE)
}

// platform 缺省归 web（已上线 web 客户端不带该字段）；未注册渠道拒绝、停用渠道拒收——防脏数据混入统计
function resolveChannel(platform, reg) {
  const key = String(platform || '').slice(0, 20) || 'web'
  const ch = reg.channels[key]
  if (!ch) return { error: 'unknown_channel' }
  if (ch.enabled === false || ch.reportEnabled === false) return { error: 'channel_disabled' }
  return { key, ch }
}

// 记录归属渠道（历史记录无 platform 按 web 处理，兼容旧数据）
function platformOf(r) { return r.platform ? String(r.platform) : 'web' }

// report 受限 meta 白名单：只保留约定字段，未知字段静默丢弃；非对象或序列化超 1KB 整体丢弃（不影响主报告）
const META_STRLIMIT = { cardId: 64, entry: 20, aiPromptVersion: 64, aiCopyVersion: 64, shareChannel: 20 }
const AI_MODES = { off: 1, static: 1, live: 1, fallback: 1 }
function sanitizeMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const m = {}
  for (const k of Object.keys(META_STRLIMIT)) {
    if (typeof raw[k] === 'string' && raw[k]) m[k] = raw[k].slice(0, META_STRLIMIT[k])
  }
  if (typeof raw.completed === 'boolean') m.completed = raw.completed
  if (typeof raw.durationMs === 'number' && isFinite(raw.durationMs)) {
    const d = Math.round(raw.durationMs)
    if (d >= 0 && d <= 86400000) m.durationMs = d
  }
  if (typeof raw.similarity === 'number' && isFinite(raw.similarity)) {
    const s = Math.round(raw.similarity)
    if (s >= 0 && s <= 100) m.similarity = s
  }
  if (Array.isArray(raw.topMatches)) {
    const tm = []
    for (const x of raw.topMatches.slice(0, 5)) {
      if (!x || typeof x !== 'object' || Array.isArray(x)) continue
      const it = {}
      if (typeof x.code === 'string' && x.code) it.code = x.code.slice(0, 20)
      if (typeof x.cn === 'string' && x.cn) it.cn = x.cn.slice(0, 50)
      if (typeof x.similarity === 'number' && isFinite(x.similarity)) {
        it.similarity = Math.min(100, Math.max(0, Math.round(x.similarity)))
      }
      if (Object.keys(it).length) tm.push(it)
    }
    if (tm.length) m.topMatches = tm
  }
  if (typeof raw.aiMode === 'string' && AI_MODES[raw.aiMode]) m.aiMode = raw.aiMode
  if (!Object.keys(m).length) return null
  if (Buffer.byteLength(JSON.stringify(m), 'utf8') > 1024) return null   // 超 1KB 整体丢弃
  return m
}

function loadLogins() {
  try {
    const arr = JSON.parse(fs.readFileSync(LOGINS_FILE, 'utf8'))
    return Array.isArray(arr) ? arr : []
  } catch (e) { return [] }
}

function saveLogins(logins) {
  const tmp = LOGINS_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(logins), 'utf8')
  fs.renameSync(tmp, LOGINS_FILE)
}

function ensureData() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })
  if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, '[]', 'utf8')
  if (!fs.existsSync(CHANNELS_FILE)) fs.writeFileSync(CHANNELS_FILE, JSON.stringify(DEFAULT_CHANNELS), 'utf8')
}

function load() {
  try {
    const arr = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))
    return Array.isArray(arr) ? arr : []
  } catch (e) { return [] }
}

function save(records) {
  const tmp = DATA_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(records), 'utf8')
  fs.renameSync(tmp, DATA_FILE)
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
}

function send(res, status, obj) {
  cors(res)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); return res.end() }

  const qs = Object.fromEntries(new URL(req.url, 'http://x').searchParams)
  const action = qs.action
  const clientIP = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?'

  // 密钥验证接口（看板密码门用）：GET ?action=verify&key=xxx → 200/403
  // 同时承担暴力破解防护：失败计数、超限锁定
  if (req.method === 'GET' && action === 'verify') {
    if (authLocked(clientIP)) return send(res, 429, { ok: false, error: 'too_many_attempts' })
    if (safeEqual(qs.key, ADMIN_KEY)) { authOK(clientIP); return send(res, 200, { ok: true }) }
    authFail(clientIP)
    return send(res, 403, { ok: false, error: 'forbidden' })
  }

  // 公开聚合接口：前端判断是否切真实稀有度（只有计数，无个人数据）
  // 统计口径铁律：对外真实数据 = 全渠道汇总（web + 抖音合计，不含 fbOnly）；minSample 是「切换真实稀有度」的
  // 全渠道样本阈值，三端共用这一个事实源。ch 参数仅供看板切片，不改变对外口径。
  if (req.method === 'GET' && action === 'summary') {
    const reg = loadChannels()
    const want = String(qs.ch || '').slice(0, 20)
    let records = load().filter(r => !r.fbOnly)   // 独立反馈条目不进稀有度统计
    if (want) {
      if (!reg.channels[want]) return send(res, 400, { ok: false, error: 'unknown_channel' })
      records = records.filter(r => platformOf(r) === want)
    } else {
      // 无 ch：对外汇总只计入 inSummary !== false 的渠道（灰度渠道可先排除在网站端稀有度之外，改 ext 即可一次切入）
      records = records.filter(r => {
        const c = reg.channels[platformOf(r)]
        return !c || !c.ext || c.ext.inSummary !== false
      })
    }
    const counts = {}
    for (const r of records) counts[r.code] = (counts[r.code] || 0) + 1
    return send(res, 200, { ok: true, total: records.length, counts, minSample: Number(reg.settings.minSample) || 300 })
  }

  if (req.method === 'GET' && action === 'stats') {
    if (authLocked(clientIP)) return send(res, 429, { ok: false, error: 'too_many_attempts' })
    if (!safeEqual(qs.key, ADMIN_KEY)) { authFail(clientIP); return send(res, 403, { ok: false, error: 'forbidden' }) }
    authOK(clientIP)
    // 按渠道过滤（看板分支页依赖，ch 与 platform 同义）：无参数 = 全量（主站汇总用）；白名单读渠道注册表
    const reg = loadChannels()
    const want = String(qs.ch || qs.platform || '').slice(0, 20)
    let records = load()
    if (want && reg.channels[want]) {
      records = records.filter(r => (r.platform ? String(r.platform) : 'web') === want)
    }
    // 关联账号档案（昵称/头像）：抖音端授权后才有，web 端无档案保持匿名 uid。
    // 从 logins.json 取 uid → 档案映射（后写覆盖先写），挂到记录上下发给看板展示；仅 stats（admin）下发。
    const profOf = {}
    for (const l of loadLogins()) {
      if (l && l.uid && (l.nickname || l.avatar)) {
        profOf[String(l.uid)] = { nickname: String(l.nickname || ''), avatar: String(l.avatar || '') }
      }
    }
    if (Object.keys(profOf).length) {
      records = records.map(r => {
        const p = r.uid && profOf[String(r.uid)]
        return p ? Object.assign({}, r, { nickname: p.nickname, avatar: p.avatar }) : r
      })
    }
    return send(res, 200, { ok: true, records })
  }

  // 按匿名 uid 查本人历史：前端旅行记录在换设备/清缓存后恢复用。
  // uid 是浏览器本地随机串（等于取件码）；只回类型/维度等级/版本/时间，不含反馈与答题明细。
  if (req.method === 'GET' && action === 'my') {
    const uid = String(qs.uid || '').slice(0, 24)
    if (!uid) return send(res, 400, { ok: false, error: 'missing uid' })
    const records = load()
      .filter(r => r.uid === uid && !r.fbOnly)   // 旅行记录只收答题结果
      .sort((a, b) => a.ts - b.ts)
      .slice(-20)
      .map(r => ({ code: r.code, cn: r.cn, levels: r.levels, v: r.v, ts: r.ts }))
    return send(res, 200, { ok: true, records })
  }

  // 渠道注册表列表（公开只回启用渠道；带 admin key 回全部，看板渠道管理面板用）
  if (req.method === 'GET' && action === 'channels') {
    const reg = loadChannels()
    const isAdmin = safeEqual(qs.key, ADMIN_KEY)
    const channels = Object.keys(reg.channels)
      .filter(k => isAdmin || reg.channels[k].enabled !== false)
      .map(k => {
        const c = reg.channels[k]
        return {
          key: k,
          name: String(c.name || k).slice(0, 30),
          enabled: c.enabled !== false,
          reportEnabled: c.reportEnabled !== false,
          order: Number(c.order) || 0
        }
      })
      .sort((a, b) => a.order - b.order)
    return send(res, 200, { ok: true, channels, minSample: Number(reg.settings.minSample) || 300 })
  }

  // 渠道生效配置（全局+渠道合并）：客户端启动拉取，失败回落本地 config（沿用 minSample 兜底模式）
  if (req.method === 'GET' && action === 'channel_config') {
    const reg = loadChannels()
    const key = String(qs.ch || '').slice(0, 20)
    const ch = reg.channels[key]
    if (!ch) return send(res, 404, { ok: false, error: 'unknown_channel' })
    return send(res, 200, {
      ok: true,
      minSample: Number(reg.settings.minSample) || 300,
      channel: {
        key,
        name: String(ch.name || key).slice(0, 30),
        enabled: ch.enabled !== false,
        reportEnabled: ch.reportEnabled !== false,
        ext: (ch.ext && typeof ch.ext === 'object' && !Array.isArray(ch.ext)) ? ch.ext : {}
      }
    })
  }

  if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method not allowed' })

  let body = ''
  let oversized = false
  req.on('data', c => { body += c; if (body.length > 10240) { oversized = true; req.destroy() } })
  req.on('end', () => {
    if (oversized) return
    let data = {}
    try { data = JSON.parse(body || '{}') } catch (e) { return send(res, 400, { ok: false, error: 'bad json' }) }

    if (data.action === 'report') {
      // 答题明细（题目ID → 选项序号）：仅选项编号，无题目原文/用户信息；限 120 题防滥用
      let detail = null
      if (data.detail && typeof data.detail === 'object' && !Array.isArray(data.detail)) {
        detail = {}
        for (const k of Object.keys(data.detail).slice(0, 120)) {
          const val = Number(data.detail[k])
          detail[String(k).slice(0, 12)] = Number.isFinite(val) ? val : -1
        }
      }
      // 渠道标识（platform）：缺省归 web（已上线 web 客户端不带该字段）；未注册/停用渠道拒绝，白名单读渠道注册表
      const reg = loadChannels()
      const cv = resolveChannel(data.platform, reg)
      if (cv.error) return send(res, cv.error === 'unknown_channel' ? 400 : 403, { ok: false, error: cv.error })
      const rec = {
        platform: cv.key,
        code: String(data.code || '').slice(0, 20),
        cn: String(data.cn || '').slice(0, 50),
        levels: String(data.levels || '').slice(0, 20),
        v: String(data.v || '').slice(0, 20),
        ts: Number(data.ts) || Date.now(),
        // 匿名设备标识：同一浏览器多次答题归为同一人（看板分组用）
        uid: String(data.uid || '').slice(0, 24),
        feedback: String(data.feedback || '无反馈').slice(0, 200),
        detail
      }
      const meta = sanitizeMeta(data.meta)
      if (meta) rec.meta = meta
      if (!rec.code || !rec.levels) return send(res, 400, { ok: false, error: 'missing fields' })
      const records = load()
      // 反馈合并去重：报告前已到的独立反馈（fbOnly/refTs）+ 旧记录已有反馈 + 报告体里捎带的反馈文本，全量并入不丢不重
      const acc = []
      const pushFb = (f) => { if (f && f.text && !acc.some(x => x.text === f.text)) acc.push(f) }
      const early = records.filter(r => r.fbOnly && r.refTs === rec.ts && platformOf(r) === rec.platform)
      early.forEach(r => pushFb({ fbId: r.fbId, text: r.feedback, at: r.ts, uid: r.uid }))
      // 幂等键 platform + v + ts：跨渠道同 ts 互不覆盖
      const i = records.findIndex(r => r.ts === rec.ts && r.v === rec.v && !r.fbOnly && platformOf(r) === rec.platform)
      if (i >= 0) {
        const prev = records[i]
        if (Array.isArray(prev.feedbacks) && prev.feedbacks.length) prev.feedbacks.forEach(pushFb)
        else if (prev.feedback && prev.feedback !== '无反馈') {
          pushFb({ fbId: 'legacy-' + prev.ts, text: prev.feedback, at: Number(prev.ts) || 0, uid: prev.uid })
        }
        if (prev.meta && typeof prev.meta === 'object') rec.meta = Object.assign({}, prev.meta, rec.meta || {})
      }
      if (rec.feedback && rec.feedback !== '无反馈') {
        pushFb({ fbId: 'rep-' + rec.ts, text: rec.feedback, at: Date.now(), uid: rec.uid })
      }
      if (acc.length) {
        rec.feedbacks = acc
        rec.feedback = acc.map(f => f.text).join(' ｜ ')
      }
      if (i >= 0) records[i] = rec; else records.push(rec)
      if (early.length) {
        const gone = new Set(early)
        for (let j = records.length - 1; j >= 0; j--) if (gone.has(records[j])) records.splice(j, 1)
      }
      if (records.length > MAX_RECORDS) records.splice(0, records.length - MAX_RECORDS)
      save(records)
      return send(res, 200, { ok: true, saved: 1 })
    }

    if (data.action === 'link') {
      // 老域名迁移：把 from 名下的记录过户到 to（uid 换了但历史要留住）。
      // 无鉴权，靠 uid 随机性保密，与 action=my 同级；只改 uid，不动其他字段。
      const from = String(data.from || '').slice(0, 24)
      const to = String(data.to || '').slice(0, 24)
      if (!from || !to || from === to) return send(res, 400, { ok: false, error: 'bad uid' })
      const records = load()
      let moved = 0
      for (const r of records) if (r.uid === from) { r.uid = to; moved++ }
      if (moved) save(records)
      return send(res, 200, { ok: true, moved })
    }

    if (data.action === 'feedback') {
      // 反馈即时独立入库：每条反馈一次调用、各自成条；fbId 幂等去重（客户端重试安全）
      // refTs/ts 命中已有结果记录 → 追加到该记录的 feedbacks（多条完整保留，feedback 为拼接文本兼容旧看板）
      // 无 refTs 或记录未落库（如上报在途）→ 独立反馈条目（fbOnly），不依赖后续答题
      const refTs = Number(data.refTs || data.ts) || 0
      const fb = String(data.feedback || data.text || '').slice(0, 200)
      const uid = String(data.uid || '').slice(0, 24)
      const fbId = String(data.fbId || '').slice(0, 48)
      if (!fb) return send(res, 400, { ok: false, error: 'missing feedback' })
      // 渠道校验与结果上报同口径（缺省 web、未注册拒绝、停用拒收），追加与独立条目两条路径都拦住
      const freg = loadChannels()
      const fcv = resolveChannel(data.platform, freg)
      if (fcv.error) return send(res, fcv.error === 'unknown_channel' ? 400 : 403, { ok: false, error: fcv.error })
      const records = load()
      if (fbId) {
        const dup = records.some(r =>
          r.fbId === fbId ||
          (Array.isArray(r.feedbacks) && r.feedbacks.some(f => f && f.fbId === fbId)))
        if (dup) return send(res, 200, { ok: true, deduped: true })
      }
      const entry = { fbId, text: fb, at: Date.now(), uid }
      const i = refTs ? records.findIndex(r => r.ts === refTs && !r.fbOnly && platformOf(r) === fcv.key) : -1
      if (i >= 0) {
        const rec = records[i]
        if (!Array.isArray(rec.feedbacks)) {
          // 老记录：原 feedback 文本升格为一条历史反馈，不再覆盖
          rec.feedbacks = (rec.feedback && rec.feedback !== '无反馈')
            ? [{ fbId: 'legacy-' + rec.ts, text: rec.feedback, at: Number(rec.ts) || 0, uid: rec.uid }] : []
        }
        rec.feedbacks.push(entry)
        rec.feedback = rec.feedbacks.map(f => f.text).join(' ｜ ')
        save(records)
        return send(res, 200, { ok: true, updated: 1 })
      }
      // 独立反馈条目：fbOnly 不进统计/旅行记录，但保留在数据里可查（platform 与结果同口径归类）
      records.push({
        platform: fcv.key,
        code: 'FEEDBACK', cn: '意见反馈', levels: '', v: '',
        ts: Date.now(), uid, feedback: fb, fbId, refTs, fbOnly: true, detail: null
      })
      if (records.length > MAX_RECORDS) records.splice(0, records.length - MAX_RECORDS)
      save(records)
      return send(res, 200, { ok: true, saved: 1 })
    }

    if (data.action === 'login') {
      // 抖音账号标识收集：客户端 tt.login（静默）取 code，这里换 openid 与匿名 uid 绑定。
      // 用途：反馈关联、体验优化对接（隐私指引已声明「抖音账号信息」）。
      // DOUYIN_APP_SECRET 未配置时退化为记录登录事件（uid+code），配上后自动升级为 openid。
      const code = String(data.code || '').slice(0, 128)
      const uid = String(data.uid || '').slice(0, 24)
      if (!code) return send(res, 400, { ok: false, error: 'missing code' })
      const finish = (openid) => {
        openid = String(openid || '')
        const logins = loadLogins()
        const exists = logins.some(l => l.uid === uid && (
          (openid && l.openid === openid) || (!openid && l.code === code)
        ))
        if (!exists) {
          logins.push({ uid, openid: openid || '', code: openid ? '' : code, at: Date.now() })
          if (logins.length > MAX_LOGINS) logins.splice(0, logins.length - MAX_LOGINS)
          saveLogins(logins)
        }
        return send(res, 200, { ok: true, bound: !!openid })
      }
      if (!DOUYIN_SECRET) return finish('')
      const u = 'https://developer.open-douyin.com/api/v1/oauth/access_token?appid=' +
        encodeURIComponent(DOUYIN_APPID) + '&secret=' + encodeURIComponent(DOUYIN_SECRET) +
        '&code=' + encodeURIComponent(code)
      https.get(u, (r) => {
        let body = ''
        r.on('data', c => body += c)
        r.on('end', () => {
          let openid = ''
          try {
            const j = JSON.parse(body)
            openid = (j.data && (j.data.openid || j.data.open_id)) || ''
          } catch (e) {}
          finish(openid)
        })
      }).on('error', () => finish(''))
      return
    }

    if (data.action === 'profile') {
      // 昵称/头像档案：抖音端 tt.getUserProfile 用户授权后上报（web 端不上报、保持匿名 uid）。
      // uid 维度 upsert（同一 uid 多次授权以最新为准），存 logins.json 与 openid 绑定同处；
      // 昵称最长 40 字、头像 URL 最长 500，白名单截断防滥用。隐私指引已声明「抖音账号数据」。
      const uid = String(data.uid || '').slice(0, 24)
      const nickname = String(data.nickname || '').slice(0, 40)
      const avatar = String(data.avatar || '').slice(0, 500)
      if (!uid) return send(res, 400, { ok: false, error: 'missing uid' })
      if (!nickname && !avatar) return send(res, 400, { ok: false, error: 'missing profile' })
      const logins = loadLogins()
      let rec = null
      for (let i = logins.length - 1; i >= 0; i--) {
        if (logins[i] && logins[i].uid === uid && (logins[i].nickname || logins[i].avatar)) { rec = logins[i]; break }
      }
      if (rec) {
        if (nickname) rec.nickname = nickname
        if (avatar) rec.avatar = avatar
        rec.pat = Date.now()
      } else {
        logins.push({ uid, openid: '', code: '', nickname, avatar, at: Date.now(), pat: Date.now() })
        if (logins.length > MAX_LOGINS) logins.splice(0, logins.length - MAX_LOGINS)
      }
      saveLogins(logins)
      return send(res, 200, { ok: true, saved: 1 })
    }

    if (data.action === 'delete') {
      // 看板删除用：按 ts 精确删除，必须带 key
      if (data.key !== ADMIN_KEY) return send(res, 403, { ok: false, error: 'forbidden' })
      const tsList = Array.isArray(data.tsList)
        ? data.tsList.map(Number).filter(n => n > 0)
        : (data.ts != null && Number(data.ts) > 0 ? [Number(data.ts)] : [])
      if (!tsList.length) return send(res, 400, { ok: false, error: 'missing ts' })
      const set = new Set(tsList)
      // 平台护栏：带 platform 时只删该渠道的记录——就算 ts 混进别的渠道也不误伤（白名单读渠道注册表）
      const reg = loadChannels()
      const scope = String(data.platform || '').slice(0, 20)
      const scoped = scope && !!reg.channels[scope]
      const platOf = r => (r.platform ? String(r.platform) : 'web')
      const inScope = r => !scoped || platOf(r) === scope
      const records = load()
      const removedRecs = records.filter(r => set.has(Number(r.ts)) && inScope(r))
      if (removedRecs.length) {
        // 删前留恢复点：整份快照（留最近 10 份）+ 被删记录进 trash.jsonl，误删可回捞
        try {
          const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').replace(/^(\d{8})(\d{6})$/, '$1-$2')
          fs.writeFileSync(path.join(DATA_DIR, 'results.json.bak-' + stamp), JSON.stringify(records), 'utf8')
          fs.appendFileSync(path.join(DATA_DIR, 'trash.jsonl'),
            removedRecs.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8')
          const baks = fs.readdirSync(DATA_DIR).filter(f => f.indexOf('results.json.bak-') === 0).sort()
          while (baks.length > 10) { try { fs.unlinkSync(path.join(DATA_DIR, baks.shift())) } catch (e) {} }
        } catch (e) {}
        const removedSet = new Set(removedRecs)
        save(records.filter(r => !removedSet.has(r)))
      }
      return send(res, 200, { ok: true, removed: removedRecs.length })
    }

    // AI 实时解读：只收人格结果四要素（code/cn/v/levels），不收 uid 与答题明细。
    // 开关在渠道 ext.ai（enabled + mode=live），关开关即整段 403，客户端自动走离线兜底。
    if (data.action === 'analysis') {
      const areg = loadChannels()
      const ach = areg.channels[String(data.platform || '').slice(0, 20) || 'douyin_card']
      const aiCfg = ach && ach.ext && ach.ext.ai
      if (!ach || !aiCfg || aiCfg.enabled !== true || aiCfg.mode !== 'live') return send(res, 403, { ok: false, error: 'ai_disabled' })
      if (!AI_API_KEY) return send(res, 503, { ok: false, error: 'ai_not_configured' })
      const code = String(data.code || '').toUpperCase().slice(0, 6)
      const cn = String(data.cn || '').slice(0, 50)
      const v = String(data.v || '').slice(0, 20)
      const levels = String(data.levels || '').toUpperCase().slice(0, 15)
      if (!/^[A-Z]{2,6}$/.test(code) || !/^[LMH]{15}$/.test(levels) || ['demo', 'standard', 'pro', 'annual'].indexOf(v) < 0) {
        return send(res, 400, { ok: false, error: 'bad_params' })
      }
      if (!aiRateOk(clientIP)) return send(res, 429, { ok: false, error: 'rate_limited' })
      const pv = v === 'annual' ? AI_PROMPT_VERSION_ANNUAL : AI_PROMPT_VERSION
      const cacheKey = [v, code, levels, pv].join('|')
      const cache = aiLoadCache()
      if (cache[cacheKey] && cache[cacheKey].copy) {
        return send(res, 200, { ok: true, mode: 'live', cached: true, promptVersion: pv, copy: cache[cacheKey].copy })
      }
      aiChat(code, cn, v, levels, (err, copy) => {
        if (err) return send(res, 502, { ok: false, error: err })
        // 重读再写，防并发请求互相覆盖；超上限按最老的淘汰
        const c2 = aiLoadCache()
        c2[cacheKey] = { copy, at: Date.now() }
        const keys = Object.keys(c2)
        if (keys.length > AI_CACHE_MAX) {
          keys.sort((a, b) => (c2[a].at || 0) - (c2[b].at || 0))
          keys.slice(0, keys.length - AI_CACHE_MAX).forEach(k => delete c2[k])
        }
        try { aiSaveCache(c2) } catch (e) {}
        send(res, 200, { ok: true, mode: 'live', cached: false, promptVersion: pv, copy })
      })
      return
    }

    // 渠道注册/配置 upsert（看板渠道管理面板用）：只增改不删——退役走 enabled:false，历史数据保持可解释
    if (data.action === 'channel') {
      if (data.key !== ADMIN_KEY) return send(res, 403, { ok: false, error: 'forbidden' })
      const key = String(data.channelKey || '').slice(0, 20)
      if (!/^[a-z0-9_]{2,20}$/.test(key)) return send(res, 400, { ok: false, error: 'bad channel key' })
      const reg = loadChannels()
      const prev = reg.channels[key] || {}
      const ch = {
        name: String(data.name != null ? data.name : (prev.name || key)).slice(0, 30) || key,
        enabled: data.enabled != null ? !!data.enabled : prev.enabled !== false,
        reportEnabled: data.reportEnabled != null ? !!data.reportEnabled : prev.reportEnabled !== false,
        order: Number(data.order != null ? data.order : prev.order) || 0,
        ext: (data.ext && typeof data.ext === 'object' && !Array.isArray(data.ext)) ? data.ext : (prev.ext || {})
      }
      reg.channels[key] = ch
      saveChannels(reg)
      return send(res, 200, { ok: true, channel: Object.assign({ key }, ch) })
    }

    send(res, 400, { ok: false, error: 'unknown action' })
  })
})

ensureData()
server.listen(PORT, '127.0.0.1', () => console.log(`skyti-api listening on 127.0.0.1:${PORT}`))
