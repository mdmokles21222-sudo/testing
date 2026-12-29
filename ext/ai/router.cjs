'use strict'
// The router: picks the configured primary provider for a job (Groq by default for text), and when it cannot serve the
// request automatically runs the SAME request on the next compatible provider (Cloudflare, then Gemini as the last
// fallback). Callers see one function: run(). Voice jobs never pass through here: they need live audio (Gemini).

const crypto = require('crypto')
const { Registry, TASKS, maskKey } = require('./registry.cjs')
const { Health, classify, scrub } = require('./health.cjs')
const { call, ADAPTER_SUPPORTS } = require('./adapters.cjs')
const { toJsonSchema, validateAgainst } = require('./schema.cjs')
const { parseJsonLoose } = require('../util.cjs')

const CACHE_MS = 120000
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 24)
const clone = (o) => (o === undefined ? o : JSON.parse(JSON.stringify(o)))
const RANK = { HEALTHY: 0, DEGRADED: 1, RATE_LIMITED: 2, UNAVAILABLE: 3 }

function aiBusy(seconds, notSetUp) {
  const e = new Error(notSetUp ? 'AI is not set up yet. Please tell the admin to add an API key.' : `The AI service is busy right now. Please try again in about ${Math.max(1, Math.ceil(seconds))} seconds.`)
  e.status = 503; e.expose = true; e.code = notSetUp ? 'ai_not_configured' : 'ai_unavailable'; e.retryAfter = Math.max(1, Math.ceil(seconds))
  return e
}

function createRouter(ctx, opts = {}) {
  const log = ctx.log || console
  const registry = opts.registry || new Registry({ hooks: { gemini: ctx.geminiKeys } })
  const emit = (type, data) => registry.activity(type, data)
  const health = new Health(emit)
  health.load(registry.health())
  const saveHealth = () => { registry.state.data.health = health.dump(); registry.state.touch() }
  const stats = { selections: { primary: 0, fallback: 0 }, fallback: { success: 0, fail: 0 } }
  const inflight = new Map()
  const cache = new Map()
  let probesRunning = 0
  let seq = 0
  const PROBE = { prompt: 'Reply with exactly this JSON and nothing else: {"ok":true}', temperature: 0, maxOut: 32 }

  const estimateTokens = (req) => Math.ceil(((req.prompt || '').length + (req.system || '').length + (req.schema ? JSON.stringify(req.schema).length : 0)) / 3)

  /** Why a provider cannot take this job. Empty list = compatible. */
  function incompatibility(taskId, entry, estIn) {
    const t = TASKS[taskId]
    const why = []
    if (!t) return ['unknown task']
    const caps = entry.caps || {}
    const sup = ADAPTER_SUPPORTS[entry.kind] || {}
    if (t.routed === false) {
      if (t.needs && t.needs.live && !(caps.live && sup.live)) why.push('no live audio support')
      if (t.needs && t.needs.audio && !(caps.audio && sup.audio)) why.push('no audio support')
      if (!why.length && entry.kind !== 'gemini') why.push('audio jobs are served by Gemini only')
      return why
    }
    if (!sup.text) why.push('text generation not supported')
    if (t.structured && (caps.json === 'none' || !sup.json)) why.push('no structured (JSON) output')
    if (t.stream && !caps.stream) why.push('no streaming')
    if (t.needs && t.needs.multimodal && !(caps.multimodal && sup.multimodal)) why.push('no multimodal input')
    if (t.estOut && Number(caps.maxOut) < t.estOut) why.push(`output limit ${caps.maxOut} is below the ${t.estOut} tokens this job can need`)
    if (Number(caps.ctx) < (estIn || 0) + (t.estOut || 0)) why.push(`context window ${caps.ctx} is too small for this input`)
    return why
  }

  function score(entry, st) {
    const q = st.rec.quota
    const quota = q && q.limitRequests > 0 && q.remainingRequests != null ? Math.max(0, Math.min(1, q.remainingRequests / q.limitRequests)) : entry.rpm > 0 ? Math.max(0, 1 - st.rec.hits.length / entry.rpm) : 0.5
    const lat = st.rec.ewma == null ? 0.5 : 1 / (1 + st.rec.ewma / 5000)
    const caps = entry.caps || {}
    const cap = (caps.json === 'schema' ? 0.7 : 0.4) + Math.min((caps.ctx || 0) / 200000, 1) * 0.3
    return quota * 40 + lat * 30 + (4 - (entry.costTier || 2)) * 10 + cap * 20
  }

  /**
   * Ordered list of units (provider + model) to try:
   *   1. healthy ones, in the admin's order for this job (1st priority, 2nd, 3rd...)
   *   2. units that are only "cooled down but not verified yet" come last (a probe verifies them in the background)
   * Cooling-down units are left out entirely.
   */
  function plan(taskId, estIn, now = Date.now()) {
    const cfg = registry.taskConfig(taskId)
    const listed = registry.list()
    const usable = listed.filter((e) => registry.configured(e))
    const sole = usable.length === 1 // one provider only: nothing to steer traffic to, so never lock it out
    const eligible = [], blocked = [], skipped = []
    for (const e of listed) {
      if (!e.enabled) { skipped.push({ entry: e.id, why: 'disabled' }); continue }
      if (!registry.configured(e)) { skipped.push({ entry: e.id, why: 'no enabled key' }); continue }
      const why = incompatibility(taskId, e, estIn)
      if (why.length) { skipped.push({ entry: e.id, why: why.join('; ') }); continue }
      const idx = cfg.order.indexOf(e.id)
      const tier = idx >= 0 ? idx + 1 : 99 // the admin's order decides: 1st priority, 2nd, 3rd...
      for (const model of registry.modelsOf(e)) {
        const creds = registry.credentialsOf(e)
        const st = health.status(e, model, creds, now)
        const u = { entry: e, model, tier, st, creds, key: `${e.id}|${model}`, score: score(e, st) }
        if (st.blocked && !sole) blocked.push(u)
        else eligible.push(u)
      }
    }
    const group = (u) => (u.st.recovering ? 1 : 0)
    eligible.sort((a, b) => group(a) - group(b) || (a.st.state === 'DEGRADED') - (b.st.state === 'DEGRADED') || a.tier - b.tier || b.score - a.score)
    return { cfg, units: eligible, blocked, skipped, recovering: eligible.filter((u) => !u.st.blocked && u.st.recovering), sole, configured: usable.length }
  }

  async function attempt(u, cred, req, taskId) {
    health.noteStart(u.entry.id, u.model)
    const t0 = Date.now()
    const r = await call(registry, u.entry, u.model, cred, { ...req, maxOut: req.maxOut || (TASKS[taskId] && TASKS[taskId].estOut ? Math.ceil(TASKS[taskId].estOut * 2) : undefined) })
    const obj = parseJsonLoose(r && r.text)
    if (!obj || typeof obj !== 'object') throw Object.assign(new Error('Model returned unreadable JSON'), { soft: true, kind: 'bad_output' })
    if (req.schema && u.entry.kind !== 'gemini') {
      const bad = validateAgainst(toJsonSchema(req.schema), obj)
      if (bad) throw Object.assign(new Error('Answer does not match the required format: ' + bad), { soft: true, kind: 'schema_mismatch' })
    }
    let value
    try { value = req.validate ? req.validate(obj) : obj } catch (err) {
      if (err && err.expose) throw Object.assign(err, { passthrough: true })
      throw Object.assign(new Error(err && err.message ? err.message : 'invalid answer'), { soft: true, kind: 'invalid_content' })
    }
    return { value, ms: Date.now() - t0, quota: r && r.quota }
  }

  const keyHook = (cred, fn, ...a) => { if (cred && ctx.geminiKeys && u_isGemini(cred) && ctx.geminiKeys[fn]) { try { ctx.geminiKeys[fn](cred.id, ...a) } catch { /* ignore */ } } }
  const u_isGemini = (cred) => cred.provider === 'gemini'
  const noteKey = (cred, state, text) => { const cur = registry.keyStatus(cred.id); if (!cur || cur.state !== state || cur.text !== text) registry.setKeyStatus(cred.id, { state, text }) }

  /** Try one unit: its keys in turn (least recently used first), a second try only for a bad answer. */
  async function tryUnit(u, req, taskId) {
    const creds = (u.st.blocked ? u.creds : u.st.usable).slice()
    creds.sort((a, b) => (a.lastUsed || 0) - (b.lastUsed || 0))
    let last = null
    for (const cred of creds.slice(0, 4)) {
      cred.lastUsed = Date.now()
      for (let n = 0; n < 2; n++) {
        try {
          const r = await attempt(u, cred, req, taskId)
          health.success(u.entry, u.model, cred, r.ms, r.quota)
          registry.usage(u.entry.id, cred.id, true)
          noteKey(cred, 'valid', 'Working')
          keyHook(cred, 'ok')
          saveHealth()
          return { ok: true, value: r.value }
        } catch (err) {
          if (err && err.passthrough) throw err
          const cls = classify(err)
          last = { cls, err }
          log.warn && log.warn(`[ai] ${u.entry.id}/${u.model} ${cls.kind}: ${scrub(err && err.message)}`)
          if (cls.scope === 'soft' && n === 0) continue
          health.failure(u.entry, u.model, cred, cls, err, Date.now(), u.creds)
          registry.usage(u.entry.id, cred.id, false)
          if (cls.kind === 'auth') { noteKey(cred, 'invalid', 'Authentication failed'); keyHook(cred, 'fail', err) }
          else if (cls.kind === 'rate_limited') { noteKey(cred, 'error', 'Rate limited'); keyHook(cred, 'fail', err) }
          saveHealth()
          break
        }
      }
      if (last && last.cls.scope !== 'credential') break // an outage or a bad answer is not fixed by another key
    }
    return { ok: false, cls: (last && last.cls) || { kind: 'error', scope: 'soft' }, err: last && last.err }
  }

  /** One tiny request to check a provider that was cooling down. Never blocks a user. */
  async function probe(u) {
    const rec = health.unit(u.key)
    if (rec.probing) return false
    rec.probing = true; rec.lastProbeAt = Date.now(); probesRunning++
    const creds = registry.credentialsOf(u.entry)
    let ok = false
    try {
      for (const cred of creds.slice(0, 3)) {
        const t0 = Date.now()
        try {
          const r = await call(registry, u.entry, u.model, cred, PROBE)
          if (!parseJsonLoose(r && r.text)) throw Object.assign(new Error('probe: unreadable answer'), { soft: true })
          health.success(u.entry, u.model, cred, Date.now() - t0, r.quota)
          noteKey(cred, 'valid', 'Working')
          ok = true
          break
        } catch (err) {
          const cls = classify(err)
          health.failure(u.entry, u.model, cred, cls.scope === 'soft' ? { kind: 'unavailable', scope: 'unit' } : cls, err, Date.now(), creds)
        }
      }
    } finally { rec.probing = false; probesRunning--; saveHealth() }
    emit('probe', { entry: u.entry.id, model: u.model, ok })
    return ok
  }

  function startProbes(p) {
    for (const u of p.recovering) {
      const rec = health.unit(u.key)
      if (rec.probing || probesRunning >= 2 || Date.now() - rec.lastProbeAt < 1000) continue
      probe(u).catch(() => {})
    }
  }

  async function execute(taskId, req, runId) {
    const estIn = estimateTokens(req)
    const p = plan(taskId, estIn)
    if (!p.sole) startProbes(p)
    let units = p.units
    let lastResort = false
    if (!units.length) {
      // everything is cooling down: allow one careful trial of the unit that recovers soonest, never a flood
      const cand = p.blocked.filter((u) => !['auth', 'not_configured', 'model_not_found', 'plan_required', 'forbidden', 'config'].includes(u.st.reason)).sort((a, b) => a.st.until - b.st.until)[0]
      const rec = cand && health.unit(cand.key)
      if (cand && Date.now() - rec.lastTrialAt > 2000) { rec.lastTrialAt = Date.now(); units = [cand]; lastResort = true }
    }
    if (!units.length) {
      if (p.blocked.length) stats.fallback.fail++
      emit('failed', { task: taskId, runId, reason: p.blocked.length ? 'all providers cooling down' : 'no provider with an enabled key' })
      if (!p.configured) throw aiBusy(0, true)
      const wait = p.blocked.length ? Math.min(...p.blocked.map((u) => (u.st.until - Date.now()) / 1000)) : 30
      throw aiBusy(wait)
    }
    const first = units[0]
    const prim = registry.get(p.cfg.primary)
    if (first.tier === 1) stats.selections.primary++
    else {
      stats.selections.fallback++
      const ps = prim && p.blocked.concat(p.units).find((u) => u.entry.id === prim.id)
      emit('selected', { task: taskId, runId, provider: first.entry.id, model: first.model, primary: p.cfg.primary, reason: ps ? (ps.st.blocked ? `${ps.st.state.toLowerCase()}:${ps.st.reason}` : ps.st.recovering ? 'recovering' : 'degraded') : 'primary has no usable key' })
    }
    let needed = first.tier !== 1
    let lastCls = null
    let prev = null
    for (const u of units) {
      if (prev && prev.entry.id !== u.entry.id) emit('failover', { task: taskId, runId, from: prev.entry.id, to: u.entry.id, model: u.model, reason: lastCls ? lastCls.kind : 'failed' })
      if (u.tier !== 1) needed = true
      if (lastResort) emit('trial', { task: taskId, runId, provider: u.entry.id, model: u.model })
      const r = await tryUnit(u, req, taskId)
      if (r.ok) {
        if (u.tier !== 1) stats.fallback.success++
        registry.recent({ task: taskId, provider: u.entry.id, backup: u.tier !== 1 })
        return r.value
      }
      lastCls = r.cls
      prev = u
    }
    if (needed) stats.fallback.fail++
    emit('failed', { task: taskId, runId, reason: lastCls ? lastCls.kind : 'failed', tried: units.length })
    if (lastCls && (lastCls.scope === 'soft' || lastCls.scope === 'request')) throw new Error('The AI service could not produce a valid answer. Please try again.')
    const waits = [...p.units, ...p.blocked].map((u) => (health.status(u.entry, u.model, u.creds).until - Date.now()) / 1000).filter((x) => x > 0)
    throw aiBusy(waits.length ? Math.min(...waits) : 15)
  }

  /** Public entry point for text jobs. */
  async function run(taskId, req) {
    const t = TASKS[taskId]
    if (!t || t.routed === false) throw new Error(`Task "${taskId}" cannot go through the text router.`)
    const runId = `${taskId}-${Date.now().toString(36)}-${++seq}`
    const key = req.idempotencyKey ? sha(`${taskId}|${req.idempotencyKey}`) : (req.user && t.cacheable) ? sha(`${taskId}|${req.user}|${req.prompt}|${req.system || ''}|${req.temperature}`) : null
    if (key) {
      const hit = cache.get(key)
      if (hit && Date.now() - hit.at < CACHE_MS) return clone(hit.value)
      if (inflight.has(key)) return clone(await inflight.get(key))
    }
    const pr = execute(taskId, req, runId)
    if (!key) return pr
    inflight.set(key, pr)
    try {
      const v = await pr
      if (t.cacheable) { cache.set(key, { at: Date.now(), value: clone(v) }); if (cache.size > 200) cache.delete(cache.keys().next().value) }
      return clone(v)
    } finally { inflight.delete(key) }
  }

  // ---------------------------------------------------------------- key tests
  const RESULTS = {
    valid: { state: 'valid', text: 'Valid: connection successful' },
    invalid: { state: 'invalid', text: 'Invalid: authentication failed' },
    unavailable: { state: 'error', text: 'Error: provider unavailable' },
    rate: { state: 'error', text: 'Error: rate limited' },
    config: { state: 'error', text: 'Error: configuration problem' },
  }
  /** A real request with this one key, classified without ever calling a rate limit or an outage an "invalid key". */
  async function testKey(id) {
    const cred = registry.credential(id)
    if (!cred) throw new Error('Key not found.')
    const e = registry.get(cred.provider)
    const model = registry.modelsOf(e)[0]
    const t0 = Date.now()
    let res, detail = ''
    try {
      const r = await call(registry, e, model, cred, PROBE)
      if (!parseJsonLoose(r && r.text)) throw Object.assign(new Error('The provider answered, but not with JSON'), { soft: true })
      health.success(e, model, cred, Date.now() - t0, r.quota)
      keyHook(cred, 'ok')
      res = RESULTS.valid
    } catch (err) {
      const cls = classify(err)
      detail = scrub(err && err.message)
      if (cls.scope !== 'request') health.failure(e, model, cred, cls.scope === 'soft' ? { kind: 'unavailable', scope: 'unit' } : cls, err, Date.now(), registry.credentialsOf(e))
      if (cls.kind === 'auth') { res = RESULTS.invalid; keyHook(cred, 'fail', err) }
      else if (cls.kind === 'rate_limited') res = RESULTS.rate
      else if (['unavailable', 'timeout'].includes(cls.kind) || cls.scope === 'soft') res = RESULTS.unavailable
      else res = RESULTS.config
    }
    const out = { ...res, detail: res.state === 'valid' ? '' : detail, ms: Date.now() - t0 }
    registry.setKeyStatus(id, { state: out.state, text: out.text, detail: out.detail })
    registry.activity('key_tested', { provider: cred.provider, label: cred.label, result: out.state, text: out.text })
    saveHealth()
    return out
  }

  // ---------------------------------------------------------------- what the admin screen shows
  function providerState(e) {
    const creds = registry.credentialsOf(e)
    if (!e.enabled || !creds.length) return { state: 'NO_KEYS', recovering: false, cooldown: 0 }
    const now = Date.now()
    let best = null
    for (const model of registry.modelsOf(e)) {
      const st = health.status(e, model, creds, now)
      if (!best || RANK[st.state] < RANK[best.state]) best = st
    }
    return { state: best.state, recovering: best.recovering, cooldown: best.blocked ? Math.max(0, Math.ceil((best.until - now) / 1000)) : 0 }
  }

  function overview() {
    const providers = registry.list().map((e) => {
      const all = registry.allCredentials().filter((c) => c.provider === e.id)
      const ps = providerState(e)
      return { id: e.id, label: e.label, keys: all.length, enabledKeys: all.filter((c) => c.enabled).length, validKeys: all.filter((c) => c.enabled && ((registry.keyStatus(c.id) || {}).state === 'valid')).length, state: ps.state, recovering: ps.recovering, cooldown: ps.cooldown, model: e.kind === 'gemini' ? registry.modelsOf(e)[0] : e.model }
    })
    const by = Object.fromEntries(providers.map((p) => [p.id, p]))
    const ok = (id) => by[id] && ['HEALTHY', 'DEGRADED'].includes(by[id].state)
    const textOk = ['groq', 'cloudflare', 'gemini'].filter(ok)
    let status
    if (!providers.some((p) => p.enabledKeys)) status = { level: 'attention', text: 'No API keys yet. Add one to switch the AI on.' }
    else if (!textOk.length) status = { level: 'attention', text: 'No AI provider is responding. Students may see a "try again" message.' }
    else if (ok('groq')) status = { level: 'ok', text: 'All good. Groq is handling text jobs.' }
    else if (textOk[0] === 'cloudflare') status = { level: 'backup', text: 'Running on Cloudflare because Groq is not available. It switches back by itself.' }
    else if (textOk[0] === 'gemini' && by.groq.enabledKeys + by.cloudflare.enabledKeys > 0) status = { level: 'backup', text: 'Running on Gemini because Groq and Cloudflare are not available. It switches back by itself.' }
    else status = { level: 'ok', text: `Text jobs are running on ${by[textOk[0]].label}. Add a Groq key to make it the first choice.` }
    const voice = ok('gemini') ? { ok: true, text: 'Voice is ready (Gemini).' } : { ok: false, text: by.gemini.enabledKeys ? 'Gemini is not responding. Voice jobs wait for it.' : 'Voice needs a Gemini key.' }
    return { providers, totalKeys: providers.reduce((a, p) => a + p.keys, 0), status, voice }
  }

  function keyList() {
    const now = Date.now()
    return registry.allCredentials().map((c) => {
      const e = registry.get(c.provider)
      const model = registry.modelsOf(e)[0]
      const st = registry.keyStatus(c.id) || { state: 'unknown', text: 'Not tested yet' }
      const blocked = health.credBlock(e.id, c.id, model, now)
      let live = null
      if (blocked) live = blocked.reason === 'rate_limited' ? { state: 'error', text: `Error: rate limited, paused ${Math.ceil((blocked.until - now) / 1000)}s` } : blocked.reason === 'auth' ? { state: 'invalid', text: 'Invalid: authentication failed' } : { state: 'error', text: `Paused (${blocked.reason.replace(/_/g, ' ')})` }
      return { id: c.id, provider: c.provider, providerLabel: e.label, label: c.label, masked: c.unreadable ? 'unreadable' : maskKey(c.key), enabled: c.enabled, env: !!c.env, accountIdSet: c.provider === 'cloudflare' ? !!c.accountId : undefined, status: live || st, testedAt: st.testedAt || null, kind: st.kind || null, method: st.method || null, detail: st.detail || '', lastOkAt: st.lastOkAt || null, lastFailAt: st.lastFailAt || null, cooldownSec: blocked ? Math.max(0, Math.ceil((blocked.until - now) / 1000)) : 0 }
    })
  }

  function taskList() {
    return Object.keys(TASKS).map((id) => {
      const t = TASKS[id]
      const cfg = registry.taskConfig(id)
      const compat = {}
      for (const e of registry.list()) compat[e.id] = incompatibility(id, e, 1500)
      return { id, label: t.label, note: t.note || '', fixed: t.routed === false, primary: cfg.primary, backups: cfg.fallbacks, order: cfg.order, compat }
    })
  }

  return { registry, health, run, plan, testKey, overview, keyList, taskList, incompatibility, stats, probe, estimateTokens, saveHealth }
}

module.exports = { createRouter }
