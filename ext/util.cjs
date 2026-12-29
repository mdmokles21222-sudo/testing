'use strict'
// Shared helpers for the new endpoints. No dependencies.

const MODELS = (process.env.TEXT_MODELS || 'gemini-3.6-flash,gemini-2.5-flash')
  .split(',').map((s) => s.trim()).filter(Boolean)

/** Remove control characters, collapse blank runs, trim, cap length. */
function cleanText(v, max) {
  if (typeof v !== 'string') return ''
  return v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\r\n?/g, '\n').trim().slice(0, max)
}

/** One-line version (for keywords, titles). */
function cleanLine(v, max) {
  return cleanText(v, max * 2).replace(/\s+/g, ' ').slice(0, max)
}

function countWords(s) {
  const m = String(s || '').match(/[A-Za-z0-9À-ɏ]+(?:['’\-][A-Za-z0-9À-ɏ]+)*/g)
  return m ? m.length : 0
}

function pick(arr) { return arr[Math.floor(Math.random() * arr.length)] }

function shuffle(arr) {
  const a = arr.slice()
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

/** Parse model JSON. Handles code fences, text around the object, trailing commas. Returns null on failure. */
function parseJsonLoose(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return null
  let s = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  const tryParse = (t) => { try { return JSON.parse(t) } catch { return undefined } }
  let v = tryParse(s)
  if (v !== undefined) return v
  const a = s.indexOf('{')
  const b = s.lastIndexOf('}')
  if (a !== -1 && b > a) {
    s = s.slice(a, b + 1)
    v = tryParse(s)
    if (v !== undefined) return v
    v = tryParse(s.replace(/,\s*([}\]])/g, '$1'))
    if (v !== undefined) return v
  }
  return null
}

/** Per-user sliding window limiter. */
class Limiter {
  constructor(max, windowMs) { this.max = max; this.windowMs = windowMs; this.hits = new Map() }
  /** Returns 0 if allowed, otherwise seconds to wait. */
  take(key) {
    const now = Date.now()
    const arr = (this.hits.get(key) || []).filter((t) => now - t < this.windowMs)
    if (arr.length >= this.max) {
      this.hits.set(key, arr)
      return Math.max(1, Math.ceil((arr[0] + this.windowMs - now) / 1000))
    }
    arr.push(now)
    this.hits.set(key, arr)
    if (this.hits.size > 3000) {
      for (const [k, v] of this.hits) if (!v.some((t) => now - t < this.windowMs)) this.hits.delete(k)
    }
    return 0
  }
}

function limitMiddleware(limiter, what) {
  return (req, res, next) => {
    const wait = limiter.take(req.username || req.ip || 'anon')
    if (wait) {
      res.set('Retry-After', String(wait))
      return res.status(429).json({ ok: false, code: 'rate_limited', retryAfter: wait, error: `Too many ${what} requests. Please wait ${wait} seconds and try again.` })
    }
    next()
  }
}

/**
 * Ask the model for JSON, trying each model in turn. `validate(obj)` must return a cleaned object or throw.
 * Never invents a result: if every model fails, it throws.
 */
async function generateJson(ctx, opts) {
  // Normal path: the provider router (configured primary first, automatic failover to any compatible provider).
  if (ctx.ai && opts.task) return ctx.ai.run(opts.task, { temperature: 0.8, ...opts })
  return generateJsonDirect(ctx, opts)
}

/** The original Gemini-only path, kept as a safety net if the router could not start. */
async function generateJsonDirect(ctx, { prompt, system, schema, temperature = 0.8, validate }) {
  const ai = ctx.getAI()
  let lastErr
  for (const model of MODELS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const config = { responseMimeType: 'application/json', temperature }
        if (system) config.systemInstruction = system
        if (schema) config.responseSchema = schema
        const response = await ai.models.generateContent({ model, contents: prompt, config })
        const obj = parseJsonLoose(response && response.text)
        if (!obj) throw new Error('Model returned unreadable JSON')
        return validate ? validate(obj) : obj
      } catch (err) {
        lastErr = err
        const msg = String((err && err.message) || err)
        ctx.log.warn(`[ext] ${model} attempt ${attempt + 1} failed: ${msg.slice(0, 200)}`)
        // A bad-format answer is worth one retry on the same model; a transport/quota error is not.
        if (!/unreadable|invalid|missing|too short|too long/i.test(msg)) break
      }
    }
  }
  const e = new Error('The AI service could not produce a valid answer. Please try again.')
  e.cause = lastErr
  throw e
}

function sendError(res, err, log) {
  log.error('[ext]', (err && err.message) || err)
  if (err && err.status && err.expose) {
    if (err.retryAfter) res.set('Retry-After', String(err.retryAfter))
    return res.status(err.status).json({ ok: false, error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.retryAfter ? { retryAfter: err.retryAfter } : {}) })
  }
  return res.status(502).json({ ok: false, code: 'ai_failed', error: 'Something went wrong while contacting the AI service. Please try again in a moment.' })
}

/** An error whose message is safe to show to the user. */
function httpError(status, message, code) {
  const e = new Error(message)
  e.status = status
  e.expose = true
  e.code = code
  return e
}

const roundHalf = (n) => Math.round(n * 2) / 2
const clampBand = (n) => {
  const x = Number(n)
  if (!Number.isFinite(x)) return null
  return roundHalf(Math.min(9, Math.max(0, x)))
}

module.exports = { MODELS, cleanText, cleanLine, countWords, pick, shuffle, parseJsonLoose, Limiter, limitMiddleware, generateJson, sendError, httpError, roundHalf, clampBand }
