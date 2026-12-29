'use strict'
// API key health monitor. Kept apart from student AI traffic: it never touches the router's cooldowns, rotation or
// provider order, and it never uses AI tokens when the provider offers an authenticated "who am I / list models"
// endpoint (Gemini: list models, Groq: list models, Cloudflare: verify token). Only when a provider has no such endpoint
// (HTTP 404/405/501 on the light check, or a Cloudflare token that cannot be verified) does it fall back to the router's
// existing tiny test request (testKey, about 30 output tokens).
//
// Results are saved per key (registry credStatus, survives restarts): state, kind, text, detail, testedAt, lastOkAt, lastFailAt.
// Scheduled checks only test keys that need it: enabled, not in a cooldown, and without a recent success.

const { scrub } = require('./health.cjs')

const MIN_INTERVAL = 10, MAX_INTERVAL = 1440
const TIMEOUT_MS = 15000
const CONCURRENCY = 3
const DEDUPE_MS = 10000 // "Refresh status" and the scheduler skip a key that was checked this recently

const KINDS = {
  ok: { state: 'valid', text: 'Valid: connection successful' },
  auth: { state: 'invalid', text: 'Invalid: authentication failed' },
  rate_limited: { state: 'error', text: 'Error: rate limited' },
  outage: { state: 'error', text: 'Error: provider outage' },
  network: { state: 'error', text: 'Error: network failure' },
  timeout: { state: 'error', text: 'Error: timed out' },
  config: { state: 'error', text: 'Error: configuration problem' },
}

function createMonitor(ctx, router) {
  const log = ctx.log || console
  const { registry, health } = router
  const inflight = new Map() // key id -> promise (no duplicate simultaneous checks of one key)
  let allRun = null // the running "check many" promise, if any
  let timer = null

  // ---------------------------------------------------------------- settings (saved with the rest of the AI state)
  const cfg = () => {
    const m = (registry.state.data.monitor = registry.state.data.monitor && typeof registry.state.data.monitor === 'object' ? registry.state.data.monitor : {})
    return { enabled: m.enabled !== false, intervalMin: Math.min(MAX_INTERVAL, Math.max(MIN_INTERVAL, Number(m.intervalMin) || 60)), lastRunAt: Number(m.lastRunAt) || 0 }
  }
  function setConfig({ enabled, intervalMin }) {
    const m = (registry.state.data.monitor = registry.state.data.monitor || {})
    if (typeof enabled === 'boolean') m.enabled = enabled
    if (intervalMin !== undefined) {
      const n = Number(intervalMin)
      if (!Number.isFinite(n) || n < MIN_INTERVAL || n > MAX_INTERVAL) throw new Error(`Choose an interval between ${MIN_INTERVAL} and ${MAX_INTERVAL} minutes.`)
      m.intervalMin = Math.round(n)
    }
    registry.state.touch()
    schedule()
    return cfg()
  }

  // ---------------------------------------------------------------- one light check (no AI tokens)
  async function get(url, headers) {
    const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
    try {
      const r = await fetch(url, { headers, signal: ctrl.signal })
      const raw = await r.text().catch(() => '')
      let j = null; try { j = JSON.parse(raw) } catch { /* not JSON */ }
      return { status: r.status, j, raw, retryAfter: Number(r.headers.get('retry-after')) || 0 }
    } catch (e) {
      if (e && e.name === 'AbortError') return { kind: 'timeout', detail: 'No answer within 15 seconds.' }
      return { kind: 'network', detail: scrub(`network error: ${(e && e.cause && e.cause.code) || (e && e.message) || e}`) }
    } finally { clearTimeout(t) }
  }

  /** Map an HTTP answer to one of KINDS (or 'unsupported' = this provider has no such endpoint). */
  function classifyHttp(p) {
    if (p.kind) return { kind: p.kind, detail: p.detail }
    const s = p.status, msg = scrub((p.j && (p.j.error && (p.j.error.message || p.j.error) || (p.j.errors && p.j.errors[0] && p.j.errors[0].message))) || p.raw)
    if (s >= 200 && s < 300) return { kind: 'ok' }
    if (s === 401 || s === 403 || (s === 400 && /API key not valid|API_KEY_INVALID|invalid api key/i.test(msg))) {
      return { kind: s === 403 && /not enabled|disabled|has not been used|billing|permission to use/i.test(msg) && !/key/i.test(msg) ? 'config' : 'auth', detail: msg }
    }
    if (s === 429) return { kind: 'rate_limited', detail: msg, retryAfter: p.retryAfter }
    if (s === 404 || s === 405 || s === 501) return { kind: 'unsupported', detail: msg }
    if (s === 408 || s >= 500) return { kind: 'outage', detail: msg || `HTTP ${s}` }
    return { kind: 'config', detail: msg || `HTTP ${s}` }
  }

  async function light(cred, entry) {
    const bearer = { Authorization: 'Bearer ' + cred.key }
    if (entry.kind === 'gemini') {
      const base = (process.env.GOOGLE_GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '')
      return classifyHttp(await get(`${base}/v1beta/models?pageSize=1`, { 'x-goog-api-key': cred.key }))
    }
    if (entry.kind === 'cloudflare') {
      const base = String(entry.baseUrl).replace(/\/+$/, '')
      const verify = async (path) => { const p = await get(base + path, bearer); const c = classifyHttp(p); if (c.kind === 'ok' && p.j && p.j.result && p.j.result.status && p.j.result.status !== 'active') return { kind: 'auth', detail: `Token is ${p.j.result.status}.` }; return c }
      if (cred.accountId) return verify(`/accounts/${encodeURIComponent(cred.accountId)}/tokens/verify`)
      let c = await verify('/user/tokens/verify')
      if (c.kind === 'ok') return c
      const p2 = await get(base + '/accounts', bearer) // account-owned tokens cannot use /user/tokens/verify
      const c2 = classifyHttp(p2)
      const list = c2.kind === 'ok' && p2.j && Array.isArray(p2.j.result) ? p2.j.result.filter((a) => a && a.id) : []
      if (list.length === 1 && !cred.env && registry.setKeyAccount) registry.setKeyAccount(cred.id, list[0].id) // remember the detected Account ID, like a real request does
      if (c2.kind === 'ok' && list.length !== 1) return { kind: 'config', detail: list.length ? 'This token can see several Cloudflare accounts. Delete the key and add it again with the Account ID.' : 'The Account ID is missing and could not be detected from this token. Delete the key and add it again with the Account ID.' } // same rule real requests follow
      return c2.kind === 'ok' ? c2 : c.kind === 'auth' && c2.kind === 'auth' ? { kind: 'unsupported', detail: c.detail } : c2.kind === 'auth' ? { kind: 'unsupported', detail: c2.detail } : c2
    }
    if (entry.baseUrl) return classifyHttp(await get(String(entry.baseUrl).replace(/\/+$/, '') + '/models', bearer)) // Groq and other OpenAI-compatible endpoints
    return { kind: 'unsupported' }
  }

  function save(cred, kind, extra = {}) {
    const prev = registry.keyStatus(cred.id) || {}
    const k = KINDS[kind] || KINDS.config, now = Date.now()
    const st = {
      state: k.state, kind, text: extra.text || k.text, detail: kind === 'ok' ? '' : scrub(extra.detail || ''), method: extra.method || 'light',
      lastOkAt: kind === 'ok' ? now : prev.lastOkAt || 0, lastFailAt: kind === 'ok' ? prev.lastFailAt || 0 : now,
    }
    registry.setKeyStatus(cred.id, st)
    if (extra.manual || prev.state !== st.state) registry.activity('key_tested', { provider: cred.provider, label: cred.label, result: st.state, text: st.text }) // scheduled checks only log a change
    return { ...st, testedAt: now }
  }

  /** Check one key now. `force` is for the admin buttons; the scheduler never forces. */
  function checkKey(id, manual = true) {
    if (inflight.has(id)) return inflight.get(id)
    const p = (async () => {
      const cred = registry.credential(id)
      if (!cred) throw new Error('Key not found.')
      const entry = registry.get(cred.provider), t0 = Date.now()
      if (!cred.key) return { ...save(cred, 'config', { detail: 'The saved key could not be read.', manual }), ms: 0 }
      let c = await light(cred, entry)
      if (c.kind === 'unsupported') {
        // no free endpoint for this provider/token: use the router's one tiny test request (it saves its own result)
        const t = await router.testKey(id)
        const prev = registry.keyStatus(id) || {}, now = Date.now()
        const kind = t.state === 'valid' ? 'ok' : t.state === 'invalid' ? 'auth' : /rate/i.test(t.text) ? 'rate_limited' : /unavailable/i.test(t.text) ? 'outage' : 'config'
        const st = { ...prev, kind, method: 'inference', lastOkAt: kind === 'ok' ? now : prev.lastOkAt || 0, lastFailAt: kind === 'ok' ? prev.lastFailAt || 0 : now }
        registry.setKeyStatus(id, st)
        return { ...st, testedAt: now, state: t.state, text: t.text, detail: t.detail || '', ms: Date.now() - t0 }
      }
      const out = save(cred, c.kind, { detail: c.detail, manual })
      return { ...out, ms: Date.now() - t0 }
    })().finally(() => { inflight.delete(id); router.saveHealth() })
    inflight.set(id, p)
    return p
  }

  // ---------------------------------------------------------------- many keys at once
  const enabledKeys = () => registry.allCredentials().filter((c) => c.enabled && c.key)
  const inCooldown = (c, now) => { const e = registry.get(c.provider); return !!(e && health.credBlock(e.id, c.id, registry.modelsOf(e)[0], now)) }

  async function runMany(creds, manual) {
    const queue = [...creds], res = { checked: 0, ok: 0, failed: 0 }
    const worker = async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        try { const r = await checkKey(c.id, manual); res.checked++; r.state === 'valid' ? res.ok++ : res.failed++ } catch (e) { log.warn && log.warn('[ai-monitor]', e && e.message) }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker))
    return res
  }

  /**
   * mode "all": every enabled key (admin "Test all").
   * mode "due": only keys that need it (admin "Refresh status" and the scheduler): never checked, failed, or last success older
   * than the interval; keys in a cooldown are skipped.
   * Disabled keys are never tested. Only one run at a time: a second request gets { running: true }.
   */
  async function checkMany(mode) {
    if (allRun) return { running: true }
    const now = Date.now(), c = cfg(), staleMs = c.intervalMin * 60000 * 0.9
    const all = enabledKeys()
    const pick = all.filter((k) => {
      const st = registry.keyStatus(k.id)
      if (mode === 'all') return true // the admin asked for everything: always re-test (a check already running for a key is shared, see checkKey)
      if (st && now - (st.testedAt || 0) < DEDUPE_MS) return false
      if (inCooldown(k, now)) return false
      return !st || st.state !== 'valid' || now - (st.lastOkAt || 0) > staleMs
    })
    allRun = runMany(pick, mode === 'all').then((r) => ({ ...r, skipped: all.length - pick.length, running: false }))
    try { const r = await allRun; const m = (registry.state.data.monitor = registry.state.data.monitor || {}); m.lastRunAt = Date.now(); registry.state.touch(); return r } finally { allRun = null }
  }

  // ---------------------------------------------------------------- schedule (timer is unref'd and never keeps the server alive)
  function schedule() {
    if (timer) { clearInterval(timer); timer = null }
    const c = cfg()
    if (!c.enabled || process.env.AI_MONITOR === 'off') return
    timer = setInterval(() => { checkMany('due').catch(() => {}) }, c.intervalMin * 60000)
    if (timer.unref) timer.unref()
  }
  const start = () => schedule()
  const stop = () => { if (timer) clearInterval(timer); timer = null }

  // ---------------------------------------------------------------- numbers for the admin screen (all from saved results)
  function summary() {
    const now = Date.now(), keys = router.keyList()
    const cat = (k) => {
      if (!k.enabled) return 'disabled'
      const c = registry.credential(k.id), e = registry.get(k.provider)
      if (c && e && health.credBlock(e.id, c.id, registry.modelsOf(e)[0], now)) return 'cooldown'
      const st = registry.keyStatus(k.id)
      if (!st) return 'unverified'
      return st.state === 'valid' ? 'active' : 'failed'
    }
    const blank = () => ({ total: 0, active: 0, failed: 0, disabled: 0, cooldown: 0, unverified: 0 })
    const total = blank(), by = {}
    let lastOk = 0, lastFail = 0
    for (const k of keys) {
      const c = cat(k), p = (by[k.provider] = by[k.provider] || blank())
      total.total++; p.total++; total[c]++; p[c]++
      const st = registry.keyStatus(k.id) || {}
      lastOk = Math.max(lastOk, st.lastOkAt || 0); lastFail = Math.max(lastFail, st.lastFailAt || 0)
    }
    const o = router.overview()
    const providers = o.providers.map((p) => ({ id: p.id, label: p.label, availability: p.state, ...(by[p.id] || blank()) }))
    return { total, providers, lastSuccessAt: lastOk || null, lastFailureAt: lastFail || null, checking: !!allRun, categories: Object.fromEntries(keys.map((k) => [k.id, cat(k)])) }
  }

  return { checkKey, checkMany, summary, config: cfg, setConfig, start, stop, schedule }
}

module.exports = { createMonitor, MIN_INTERVAL, MAX_INTERVAL }
