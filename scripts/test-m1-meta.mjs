// M1 后端契约回归（本地起服务，临时数据目录，不碰线上数据）
// 覆盖：meta 白名单/丢弃、幂等键 platform+v+ts、跨渠道同 ts 不覆盖、feedback refTs 带 platform、
//       早期 fbOnly 并入带 platform、summary inSummary 口径、停用渠道拒收
// 用法：node scripts/test-m1-meta.mjs
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'skyti-m1-'))
const PORT = 8799
const BASE = `http://127.0.0.1:${PORT}`
const KEY = 'local-test-key'
const TS = 1798463084000

let pass = 0, fail = 0
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' — ' + JSON.stringify(extra) : '')) }
}

const seedChannels = {
  schema: 2,
  settings: { minSample: 300 },
  channels: {
    web: { name: '网页端', enabled: true, reportEnabled: true, order: 1, ext: {} },
    douyin_card: { name: '抖音兴趣卡', enabled: true, reportEnabled: true, order: 2, ext: { inSummary: false } },
  },
}
fs.writeFileSync(path.join(DIR, 'channels.json'), JSON.stringify(seedChannels))
fs.writeFileSync(path.join(DIR, 'results.json'), JSON.stringify([
  { platform: 'web', code: 'AAA', cn: 'A', levels: 'L/L/L', v: 'standard', ts: 1, uid: 'u1', feedback: '无反馈', detail: null },
  { code: 'BBB', cn: 'B', levels: 'M/M/M', v: 'standard', ts: 2, uid: 'u2', feedback: '无反馈', detail: null }, // 历史无 platform 记录
  { platform: 'web', code: 'CCC', cn: 'C', levels: 'H/H/H', v: 'standard', ts: 3, uid: 'u3', feedback: '无反馈', detail: null },
]))

const child = spawn(process.execPath, [path.resolve('server/skyti-api.js')], {
  env: { ...process.env, SKYTI_PORT: String(PORT), SKYTI_DATA_DIR: DIR, SKYTI_KEY: KEY },
  stdio: ['ignore', 'pipe', 'pipe'],
})
child.stderr.on('data', d => process.stderr.write('[srv] ' + d))

const post = async (body) => {
  const r = await fetch(BASE + '/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  return { status: r.status, body: await r.json() }
}
const get = async (q) => (await fetch(BASE + '/?' + q)).json()
const records = () => JSON.parse(fs.readFileSync(path.join(DIR, 'results.json'), 'utf8'))
const waitReady = async () => {
  for (let i = 0; i < 60; i++) {
    try { await fetch(BASE + '/?action=summary'); return } catch (e) { await new Promise(r => setTimeout(r, 100)) }
  }
  throw new Error('server not ready')
}

const baseReport = (over = {}) => ({
  action: 'report', platform: 'douyin_card', v: 'demo', code: 'ZZZ', cn: '测试人格',
  levels: 'L/M/H', ts: TS, uid: 'udy1', feedback: '无反馈', ...over,
})

async function main() {
  await waitReady()

  // 1. summary 基线（不含 fbOnly，历史无 platform 归 web）
  const s0 = await get('action=summary')
  ok('summary 基线 total=3', s0.total === 3, s0)

  // 2. 兴趣卡上报：inSummary=false → 对外汇总不变，渠道切片能查到
  const r1 = await post(baseReport())
  ok('兴趣卡上报成功', r1.status === 200 && r1.body.ok, r1.body)
  const s1 = await get('action=summary')
  ok('inSummary=false：对外 total 仍为 3', s1.total === 3, s1)
  const sCh = await get('action=summary&ch=douyin_card')
  ok('渠道切片 ch=douyin_card total=1', sCh.total === 1, sCh)
  const sWeb = await get('action=summary&ch=web')
  ok('渠道切片 ch=web total=3', sWeb.total === 3, sWeb)

  // 3. 同渠道同 v 同 ts 重复上报 → 幂等
  const r2 = await post(baseReport({ cn: '重复上报' }))
  ok('同渠道重复上报幂等', r2.body.ok && records().filter(r => r.platform === 'douyin_card' && r.ts === TS).length === 1, records().length)

  // 4. 跨渠道同 v 同 ts → 不互相覆盖
  const r3 = await post(baseReport({ platform: 'web', cn: '网页端同 ts' }))
  ok('跨渠道同 ts 各存一条', r3.body.ok && records().filter(r => r.ts === TS && !r.fbOnly).length === 2, records().filter(r => r.ts === TS))

  // 5. meta 合法：只留白名单字段，未知字段丢弃
  const ts2 = TS + 10
  await post(baseReport({
    ts: ts2,
    meta: {
      cardId: 'card_7725170508915919667_ext', entry: 'feed_card', completed: true, durationMs: 182000.4,
      similarity: 86.6, topMatches: [{ code: 'A', cn: '甲', similarity: 86.4, extra: 'x' }, { code: 'B' }],
      aiMode: 'static', aiPromptVersion: 'demo-ai-v1', aiCopyVersion: 'demo-copy-v1',
      shareChannel: 'douyin_card', hacker: 'dropme', uid2: 'dropme',
    },
  }))
  const m1 = records().find(r => r.ts === ts2).meta
  ok('meta 合法字段入库', m1 && m1.cardId === 'card_7725170508915919667_ext' && m1.aiMode === 'static' && m1.completed === true, m1)
  ok('meta 数值取整', m1.durationMs === 182000 && m1.similarity === 87, m1)
  ok('meta 未知字段丢弃', !('hacker' in m1) && !('uid2' in m1), m1)
  ok('meta topMatches 只留三项字段', m1.topMatches.length === 2 && !('extra' in m1.topMatches[0]) && m1.topMatches[0].similarity === 86, m1.topMatches)

  // 6. 重复上报合并 meta：新字段覆盖同名，旧字段保留，空对象不抹旧值
  await post(baseReport({ ts: ts2, meta: { similarity: 90 } }))
  let m2 = records().find(r => r.ts === ts2).meta
  ok('重复上报合并 meta（新覆盖同名字段）', m2.similarity === 90 && m2.cardId === 'card_7725170508915919667_ext', m2)
  await post(baseReport({ ts: ts2 }))
  m2 = records().find(r => r.ts === ts2).meta
  ok('无 meta 重复上报不抹旧值', m2 && m2.cardId === 'card_7725170508915919667_ext', m2)

  // 7. meta 非法/超长：整体丢弃但不影响主报告
  const ts3 = TS + 20
  const rBad = await post(baseReport({ ts: ts3, meta: 'not-an-object' }))
  ok('meta 非对象：主报告照常保存', rBad.body.ok && records().some(r => r.ts === ts3) && !('meta' in records().find(r => r.ts === ts3)), rBad.body)
  const ts4 = TS + 30
  const big = { cardId: 'c'.repeat(64), entry: 'e'.repeat(20), aiPromptVersion: 'p'.repeat(64), aiCopyVersion: 'v'.repeat(64), shareChannel: 's'.repeat(20), topMatches: Array.from({ length: 5 }, (_, i) => ({ code: ('C' + i + 'x'.repeat(18)).slice(0, 20), cn: '人'.repeat(50), similarity: 50 })) }
  ok('超长 meta 序列化 >1KB', Buffer.byteLength(JSON.stringify(big), 'utf8') > 1024, Buffer.byteLength(JSON.stringify(big), 'utf8'))
  const rBig = await post(baseReport({ ts: ts4, meta: big }))
  ok('meta 超限整体丢弃、主报告保存', rBig.body.ok && records().some(r => r.ts === ts4) && !('meta' in records().find(r => r.ts === ts4)), rBig.body)

  // 8. feedback refTs 带 platform：跨渠道同 ts 不误挂
  const tsWeb = 7777
  await post(baseReport({ platform: 'web', ts: tsWeb, cn: '网页端记录', meta: null }))
  const fb = await post({ action: 'feedback', platform: 'douyin_card', refTs: tsWeb, feedback: '兴趣卡反馈', uid: 'udy1', fbId: 'fb-cross-1' })
  const recWeb = records().find(r => r.ts === tsWeb && r.v === 'demo')
  const fbOnly = records().find(r => r.fbOnly && r.fbId === 'fb-cross-1')
  ok('跨渠道同 ts 的反馈不挂到 web 记录', fb.body.ok && !recWeb.feedbacks && !!fbOnly && fbOnly.platform === 'douyin_card', { recWeb, fbOnly })
  // 同渠道 refTs 正常挂载
  await post({ action: 'feedback', platform: 'douyin_card', refTs: ts3, feedback: '同渠道反馈', uid: 'udy1', fbId: 'fb-same-1' })
  const recDy = records().find(r => r.ts === ts3)
  ok('同渠道 refTs 反馈正常挂载', recDy.feedbacks && recDy.feedbacks.some(f => f.fbId === 'fb-same-1'), recDy.feedbacks)

  // 9. 早期 fbOnly 并入：只并同渠道
  await post({ action: 'feedback', platform: 'web', refTs: 9999, feedback: 'web 的早期反馈', uid: 'u9', fbId: 'fb-early-web' })
  await post({ action: 'feedback', platform: 'douyin_card', refTs: 9999, feedback: '兴趣卡早期反馈', uid: 'u9', fbId: 'fb-early-dy' })
  await post(baseReport({ platform: 'douyin_card', ts: 9999, v: 'pro', code: 'YYY', levels: 'L/L/L' }))
  const rec9999dy = records().find(r => r.ts === 9999 && r.platform === 'douyin_card' && !r.fbOnly)
  const webEarly = records().find(r => r.fbOnly && r.fbId === 'fb-early-web')
  ok('早期 fbOnly 只并入同渠道', !!webEarly && rec9999dy.feedbacks.some(f => f.fbId === 'fb-early-dy') && !rec9999dy.feedbacks.some(f => f.fbId === 'fb-early-web'), rec9999dy.feedbacks)

  // 10. 停用渠道拒收
  const off = await post({ action: 'channel', key: KEY, channelKey: 'douyin_card', reportEnabled: false })
  ok('管理员可停用渠道', off.body.ok, off.body)
  const rOff = await post(baseReport({ ts: TS + 99 }))
  ok('停用渠道上报 403 channel_disabled', rOff.status === 403 && rOff.body.error === 'channel_disabled', rOff)

  // 11. 改 inSummary=true 后兴趣卡样本并入对外汇总
  await post({ action: 'channel', key: KEY, channelKey: 'douyin_card', reportEnabled: true, ext: { inSummary: true } })
  const sOn = await get('action=summary')
  ok('inSummary=true 后对外 total 变大', sOn.total > s1.total, { before: s1.total, after: sOn.total })
  const cfg = await get('action=channel_config&ch=douyin_card')
  ok('channel_config 下发 ext 开关', cfg.ok && cfg.channel.ext.inSummary === true, cfg.channel)

  console.log(`\n${pass} passed, ${fail} failed`)
}
main().catch(e => { fail++; console.error(e) }).finally(() => {
  child.kill()
  fs.rmSync(DIR, { recursive: true, force: true })
  process.exit(fail ? 1 : 0)
})
