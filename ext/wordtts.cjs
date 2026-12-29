'use strict'
// Word pronunciation for the Vocabulary screen. Gemini is NEVER used here.
//
// POST /api/word-tts { text }  ->  { ok: true, audio: <base64>, mimeType: 'audio/mpeg' | 'audio/wav' }
//
// Providers, tried in this order (only the ones that have a key in Admin > AI, or in the server settings):
//   1. Cloudflare Workers AI  @cf/myshell-ai/melotts  (very cheap), then @cf/deepgram/aura-1
//   2. Groq                   canopylabs/orpheus-v1-english (small free limits, 200 characters max)
// Every answer is cached in memory by text, so a word that was heard once never calls a provider again
// (until the server restarts). The browser also keeps its own copy.
//
// Change the Cloudflare model order with WORD_TTS_CF_MODELS="@cf/deepgram/aura-1,@cf/myshell-ai/melotts".

const { cleanLine, httpError, sendError } = require('./util.cjs')

const CF_MODELS = () => (process.env.WORD_TTS_CF_MODELS || '@cf/myshell-ai/melotts,@cf/deepgram/aura-1').split(',').map((s) => s.trim()).filter(Boolean)
const GROQ_MODEL = () => process.env.WORD_TTS_GROQ_MODEL || 'canopylabs/orpheus-v1-english'
const GROQ_VOICE = () => process.env.WORD_TTS_GROQ_VOICE || 'diana'
const MAX_CHARS = 60
const MAX_CACHE = 3000
const TIMEOUT = 15000

const cache = new Map() // text -> { audio, mimeType }
const accounts = new Map() // credential id -> account id

const remember = (k, v) => { if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value); cache.set(k, v) }
const tryJson = (s) => { try { return JSON.parse(s) } catch { return null } }

/** Cloudflare answers either with JSON { result: { audio: base64 } } or with raw audio bytes, depending on the model. Accept both. */
async function readCloudflare(r) {
  const type = String(r.headers.get('content-type') || '')
  if (/^audio\//i.test(type) || /octet-stream/i.test(type)) {
    const buf = Buffer.from(await r.arrayBuffer())
    if (!r.ok || buf.length < 100) throw new Error('Cloudflare returned no audio')
    return { audio: buf.toString('base64'), mimeType: /wav/i.test(type) ? 'audio/wav' : 'audio/mpeg' }
  }
  const raw = await r.text()
  const j = tryJson(raw)
  if (!r.ok || !j || j.success === false) {
    const msg = j && Array.isArray(j.errors) && j.errors[0] && j.errors[0].message
    throw new Error(msg || `Cloudflare HTTP ${r.status}`)
  }
  const res = j.result
  const b64 = typeof res === 'string' ? res : res && (res.audio || res.response)
  if (typeof b64 !== 'string' || b64.length < 100) throw new Error('Cloudflare returned no audio')
  return { audio: b64, mimeType: 'audio/mpeg' }
}

async function cloudflareAccount(base, cred) {
  if (cred.accountId) return cred.accountId
  if (accounts.has(cred.id)) return accounts.get(cred.id)
  const r = await fetch(`${base}/accounts`, { headers: { Authorization: 'Bearer ' + cred.key }, signal: AbortSignal.timeout(TIMEOUT) })
  const j = tryJson(await r.text())
  const list = (j && Array.isArray(j.result) ? j.result : []).filter((a) => a && a.id)
  if (list.length !== 1) throw new Error('Cloudflare Account ID is missing. Add it to the Cloudflare key in Admin > AI.')
  accounts.set(cred.id, list[0].id)
  return list[0].id
}

async function viaCloudflare(registry, text) {
  const entry = registry.get('cloudflare')
  if (!entry || !entry.enabled) return null
  const creds = registry.credentialsOf(entry)
  if (!creds.length) return null
  const base = String(entry.baseUrl || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '')
  let lastErr = null
  for (const cred of creds.slice(0, 2)) {
    let account
    try { account = await cloudflareAccount(base, cred) } catch (e) { lastErr = e; continue }
    for (const model of CF_MODELS()) {
      if (!/^[@A-Za-z0-9._/-]+$/.test(model)) continue
      const body = /melotts/i.test(model) ? { prompt: text, lang: 'en' } : { text, encoding: 'mp3' }
      try {
        const r = await fetch(`${base}/accounts/${encodeURIComponent(account)}/ai/run/${model}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cred.key }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT),
        })
        return await readCloudflare(r)
      } catch (e) { lastErr = e }
    }
  }
  if (lastErr) throw lastErr
  return null
}

async function viaGroq(registry, text) {
  const entry = registry.get('groq')
  if (!entry || !entry.enabled) return null
  const creds = registry.credentialsOf(entry)
  if (!creds.length || text.length > 200) return null
  const base = String(entry.baseUrl || 'https://api.groq.com/openai/v1').replace(/\/+$/, '')
  let lastErr = null
  for (const cred of creds.slice(0, 2)) {
    try {
      const r = await fetch(`${base}/audio/speech`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cred.key },
        body: JSON.stringify({ model: GROQ_MODEL(), input: text, voice: GROQ_VOICE(), response_format: 'wav' }), signal: AbortSignal.timeout(TIMEOUT),
      })
      if (!r.ok) throw new Error(`Groq HTTP ${r.status}: ${(await r.text()).slice(0, 160)}`)
      const buf = Buffer.from(await r.arrayBuffer())
      if (buf.length < 100) throw new Error('Groq returned no audio')
      return { audio: buf.toString('base64'), mimeType: 'audio/wav' }
    } catch (e) { lastErr = e }
  }
  if (lastErr) throw lastErr
  return null
}

/** Pure function so it can be tested with a fake registry. */
async function synth(registry, text) {
  const key = text.toLowerCase()
  const hit = cache.get(key)
  if (hit) return hit
  const errors = []
  for (const run of [viaCloudflare, viaGroq]) {
    try {
      const v = await run(registry, text)
      if (v) { remember(key, v); return v }
    } catch (e) { errors.push(e.message) }
  }
  throw httpError(503, errors.length ? 'Pronunciation is not available right now.' : 'Pronunciation needs a Cloudflare or Groq key. Add one in Admin > AI.')
}

function handler(ctx) {
  return async (req, res) => {
    try {
      const text = cleanLine(req.body && req.body.text, MAX_CHARS)
      if (!text || !/\p{L}/u.test(text)) throw httpError(400, 'No text to speak.')
      const registry = ctx.ai && ctx.ai.registry
      if (!registry) throw httpError(503, 'Pronunciation is not available right now.')
      const v = await synth(registry, text)
      res.json({ ok: true, audio: v.audio, mimeType: v.mimeType })
    } catch (err) { sendError(res, err, ctx.log) }
  }
}

module.exports = { handler, synth, _cache: cache }
