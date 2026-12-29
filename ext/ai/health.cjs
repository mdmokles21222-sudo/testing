'use strict'
// Health and cooldown tracking. Everything is in memory and driven by real traffic: there are no timers or
// background jobs. A cooldown simply stops being enforced once its time passes; the router then verifies the
// provider with one tiny probe request before it becomes eligible as a primary again.
//
// A "unit" is one endpoint + one model (the thing that actually has a quota). A provider with two models is two units.
// Rate limits and bad keys belong to a credential (per model for rate limits); outages belong to the unit.

const STATES = { HEALTHY: 'HEALTHY', DEGRADED: 'DEGRADED', RATE_LIMITED: 'RATE_LIMITED', UNAVAILABLE: 'UNAVAILABLE' }
const CAPS_S = { rateLimited: 600, unavailable: 300, auth: 1800, not_configured: 120, model_not_found: 1800, plan_required: 1800, forbidden: 1800, config: 1800 }

/** Remove anything that looks like a secret before an error text is stored or shown. */
function scrub(s) {
  return String(s || '').replace(/(gsk_|sk-|AIza|AQ\.|cfut_|Bearer\s+)[A-Za-z0-9_\-.]{6,}/g, '$1…').replace(/\s+/g, ' ').slice(0, 220)
}

function parseRetryFromMessage(msg) {
  const m = /(?:try again|retry)[^0-9]{0,20}(?:in\s*)?(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds|m|min)?/i.exec(msg || '')
  if (!m) return 0
  const n = Number(m[1])
  const u = (m[2] || 's').toLowerCase()
  return u === 'ms' ? n : u.startsWith('m') && u !== 'ms' ? n * 60000 : n * 1000
}

/**
 * Turn any provider error into one of a few kinds.
 * scope: credential = another key of the same provider may work; unit = this endpoint/model is down;
 *        soft = the answer was bad but the provider is fine; request = this particular request does not fit.
 */
function classify(err) {
  const msg = String((err && err.message) || err || '')
  const hint = err && err.kindHint
  if (hint === 'rate_limited') return { kind: 'rate_limited', scope: 'credential', retryAfterMs: Number(err.retryAfterMs) || parseRetryFromMessage(msg) }
  if (hint === 'auth') return { kind: 'auth', scope: 'credential' }
  if (hint === 'model_not_found') return { kind: 'model_not_found', scope: 'unit' }
  if (hint === 'plan_required' || hint === 'forbidden' || hint === 'config') return { kind: hint, scope: 'credential' }
  if (hint === 'timeout') return { kind: 'timeout', scope: 'unit' }
  if (hint === 'bad_request') return { kind: 'bad_request', scope: 'request' }
  let status = Number(err && (err.status || err.statusCode)) || 0
  if (!status) { const m = /\b(4\d\d|5\d\d)\b/.exec(msg); if (m && /status|code|error|HTTP/i.test(msg)) status = Number(m[1]) }
  if (err && err.soft) return { kind: err.kind || 'bad_output', scope: 'soft' }
  if (err && err.name === 'TimeoutError') return { kind: 'timeout', scope: 'unit' }
  if (/No Gemini API key/i.test(msg)) return { kind: 'not_configured', scope: 'credential' }
  if (status === 401 || status === 403 || /API key not valid|API_KEY_INVALID|PERMISSION_DENIED|invalid api key|incorrect api key|unauthori[sz]ed/i.test(msg)) return { kind: 'auth', scope: 'credential' }
  if (status === 429 || /RESOURCE_EXHAUSTED|rate.?limit|quota|too many requests/i.test(msg)) {
    return { kind: 'rate_limited', scope: 'credential', retryAfterMs: Number(err && err.retryAfterMs) || parseRetryFromMessage(msg) }
  }
  if (status === 404) return { kind: 'model_not_found', scope: 'unit' }
  if (status === 408 || status >= 500 || (err && err.network) || /fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket hang up|UND_ERR|network error|overloaded|UNAVAILABLE/i.test(msg)) return { kind: 'unavailable', scope: 'unit' }
  if (status === 400 || status === 422) {
    if (/does not match|json_validate|json mode|failed to generate json|schema|invalid json/i.test(msg)) return { kind: 'schema_mismatch', scope: 'soft' }
    return { kind: 'bad_request', scope: 'request' }
  }
  return { kind: 'error', scope: 'soft' }
}

class Health {
  constructor(emit) {
    this.emit = emit || (() => {})
    this.units = new Map()
    this.creds = new Map() // `${entry}|${cred}|${model}` (rate limits) or `${entry}|${cred}|*` (bad key)
  }

  unit(key) {
    let r = this.units.get(key)
    if (!r) {
      r = { until: 0, reason: '', level: 0, softFails: 0, ewma: null, ok: 0, fail: 0, lastError: '', lastErrorAt: 0, lastOkAt: 0, unverified: false, probing: false, lastProbeAt: 0, lastTrialAt: 0, wasDown: false, quota: null, hits: [] }
      this.units.set(key, r)
    }
    return r
  }

  credBlock(entryId, credId, model, now) {
    const a = this.creds.get(`${entryId}|${credId}|*`)
    if (a && a.until > now) return a
    const b = this.creds.get(`${entryId}|${credId}|${model}`)
    if (b && b.until > now) return b
    return null
  }

  /** Current state of a unit. `blocked` = must not be used for normal traffic right now. */
  status(entry, model, creds, now = Date.now()) {
    const r = this.unit(`${entry.id}|${model}`)
    const usable = creds.filter((c) => !this.credBlock(entry.id, c.id, model, now))
    const out = { usable, blocked: false, until: 0, reason: '', recovering: false, state: STATES.HEALTHY, rec: r }
    if (r.until > now) { Object.assign(out, { blocked: true, until: r.until, reason: r.reason }) }
    else if (creds.length && !usable.length) {
      const blocks = creds.map((c) => this.credBlock(entry.id, c.id, model, now)).filter(Boolean)
      const soonest = blocks.reduce((a, b) => (a && a.until < b.until ? a : b), null)
      Object.assign(out, { blocked: true, until: soonest ? soonest.until : now, reason: soonest ? soonest.reason : 'unavailable' })
    } else if (entry.rpm > 0) {
      r.hits = r.hits.filter((t) => now - t < 60000)
      if (r.hits.length >= entry.rpm) Object.assign(out, { blocked: true, until: r.hits[0] + 60000, reason: 'quota_guard' })
    }
    if (out.blocked) out.state = out.reason === 'rate_limited' || out.reason === 'quota_guard' ? STATES.RATE_LIMITED : STATES.UNAVAILABLE
    else if (r.unverified) { out.state = STATES.DEGRADED; out.recovering = true }
    else if (r.softFails >= 3 || (r.ewma != null && r.ewma > 20000)) out.state = STATES.DEGRADED
    return out
  }

  noteStart(entryId, model) { this.unit(`${entryId}|${model}`).hits.push(Date.now()) }

  success(entry, model, cred, ms, quota) {
    const r = this.unit(`${entry.id}|${model}`)
    const was = r.wasDown
    r.ok++; r.softFails = 0; r.level = 0; r.until = 0; r.unverified = false; r.reason = ''; r.wasDown = false; r.lastOkAt = Date.now()
    r.ewma = r.ewma == null ? ms : Math.round(r.ewma * 0.7 + ms * 0.3)
    if (quota) r.quota = { ...quota, at: Date.now() }
    if (cred) { this.creds.delete(`${entry.id}|${cred.id}|${model}`); this.creds.delete(`${entry.id}|${cred.id}|*`) }
    if (was) this.emit('recovered', { entry: entry.id, model })
  }

  durationMs(entry, cls, level) {
    const cd = entry.cooldown || {}
    const baseS = cls.kind === 'rate_limited' ? cd.rateLimited ?? 30 : cls.kind === 'auth' ? cd.auth ?? 600 : cls.kind === 'not_configured' ? 30 : ['model_not_found', 'plan_required', 'forbidden', 'config'].includes(cls.kind) ? 600 : cd.unavailable ?? 15
    const cap = (CAPS_S[cls.kind === 'timeout' || cls.kind === 'unavailable' ? 'unavailable' : cls.kind === 'rate_limited' ? 'rateLimited' : cls.kind] || 300) * 1000
    if (cls.kind === 'rate_limited' && cls.retryAfterMs) return Math.min(900000, Math.max(1000, cls.retryAfterMs))
    return Math.min(cap, Math.max(300, baseS * 1000 * 2 ** Math.min(level, 6)))
  }

  failure(entry, model, cred, cls, err, now = Date.now(), allCreds = []) {
    const r = this.unit(`${entry.id}|${model}`)
    r.fail++; r.lastError = scrub(err && err.message || err); r.lastErrorAt = now
    if (err && err.quota) r.quota = { ...err.quota, at: now }
    if (cls.scope === 'soft') { r.softFails++; return null }
    if (cls.scope === 'request') return null
    r.level = Math.min(r.level + 1, 7)
    const ms = this.durationMs(entry, cls, r.level - 1)
    const until = now + ms
    let providerDown = true
    if (cls.scope === 'credential' && cred) {
      const key = `${entry.id}|${cred.id}|${cls.kind === 'rate_limited' ? model : '*'}`
      this.creds.set(key, { until, reason: cls.kind, level: r.level })
      // another key of the same provider still works: the provider itself stays eligible
      providerDown = allCreds.filter((c) => !this.credBlock(entry.id, c.id, model, now)).length === 0
    } else {
      r.until = until; r.reason = cls.kind
    }
    if (providerDown) { r.unverified = true; r.wasDown = true }
    this.emit('cooldown', { entry: entry.id, model, kind: cls.kind, seconds: Math.round(ms / 100) / 10, credential: cred ? cred.id : null, providerDown, detail: r.lastError })
    return { until, ms }
  }

  /** Plain-object copy of everything worth keeping across a restart. */
  dump() {
    const units = {}
    for (const [k, r] of this.units) units[k] = { until: r.until, reason: r.reason, level: r.level, softFails: r.softFails, ewma: r.ewma, ok: r.ok, fail: r.fail, lastError: r.lastError, lastErrorAt: r.lastErrorAt, lastOkAt: r.lastOkAt, unverified: r.unverified, wasDown: r.wasDown }
    return { units, creds: Object.fromEntries(this.creds) }
  }
  load(d) {
    if (!d || typeof d !== 'object') return
    for (const [k, v] of Object.entries(d.units || {})) Object.assign(this.unit(k), v, { probing: false })
    for (const [k, v] of Object.entries(d.creds || {})) this.creds.set(k, v)
  }

  /** Forget an active cooldown (admin "Test now" or a successful probe). */
  clear(entry, model) {
    const r = this.unit(`${entry.id}|${model}`)
    r.until = 0; r.level = 0; r.unverified = false
    for (const k of [...this.creds.keys()]) if (k.startsWith(entry.id + '|') && (k.endsWith('|' + model) || k.endsWith('|*'))) this.creds.delete(k)
  }
}

module.exports = { Health, classify, scrub, STATES }
