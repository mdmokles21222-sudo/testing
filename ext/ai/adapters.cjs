'use strict'
// One independent adapter per provider. Each one owns its URL, authentication, request body, response parsing and
// error mapping, and returns { text, quota?, usage? } or throws an Error with { status, kindHint, retryAfterMs, quota }.
// The health engine then treats every provider's errors the same way.

const { toJsonSchema } = require('./schema.cjs')

function withTimeout(promise, ms, what) {
  let t
  const timer = new Promise((_, rej) => { t = setTimeout(() => { const e = new Error(`${what} timed out after ${Math.round(ms / 1000)}s`); e.name = 'TimeoutError'; rej(e) }, ms) })
  return Promise.race([promise, timer]).finally(() => clearTimeout(t))
}
const soft = (message, kind) => Object.assign(new Error(message), { soft: true, kind })

function parseRetryAfter(h) {
  if (!h) return 0
  const secs = Number(h)
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000)
  const d = Date.parse(h)
  return Number.isFinite(d) ? Math.max(0, d - Date.now()) : 0
}
function readQuota(headers) {
  const n = (k) => { const v = headers.get(k); return v == null || v === '' ? null : Number(v) }
  const q = { remainingRequests: n('x-ratelimit-remaining-requests'), limitRequests: n('x-ratelimit-limit-requests'), remainingTokens: n('x-ratelimit-remaining-tokens') }
  return q.remainingRequests == null && q.remainingTokens == null ? null : q
}

/** fetch with a timeout; network failures become a recognisable "unavailable" error. */
async function http(url, init, entry) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), entry.timeoutMs || 60000)
  try {
    const r = await fetch(url, { ...init, signal: ctrl.signal })
    const raw = await r.text().catch(() => '')
    return { r, raw }
  } catch (e) {
    if (e && e.name === 'AbortError') throw Object.assign(new Error(`${entry.label} timed out`), { name: 'TimeoutError' })
    throw Object.assign(new Error(`network error: ${(e && e.cause && e.cause.code) || (e && e.message) || e}`), { network: true })
  } finally { clearTimeout(timer) }
}
const tryJson = (s) => { try { return JSON.parse(s) } catch { return null } }

// ------------------------------------------------------------------------------------------------ Gemini (REST)
// Gemini answers are requested directly with the chosen key, so each key has its own health.
async function callGemini(entry, model, cred, req) {
  const base = (process.env.GOOGLE_GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '')
  const body = {
    contents: [{ role: 'user', parts: [{ text: req.prompt }] }],
    generationConfig: { temperature: req.temperature, responseMimeType: 'application/json', ...(req.schema ? { responseSchema: req.schema } : {}) },
  }
  if (req.system) body.systemInstruction = { parts: [{ text: req.system }] }
  // no output cap on purpose: Gemini's thinking tokens count against it and would cut the JSON short
  const { r, raw } = await http(`${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cred.key }, body: JSON.stringify(body) }, entry)
  const j = tryJson(raw)
  if (!r.ok) {
    const e = new Error((j && j.error && j.error.message) || raw.slice(0, 300) || `HTTP ${r.status}`)
    e.status = r.status
    const st = j && j.error && j.error.status
    if (st === 'RESOURCE_EXHAUSTED') e.kindHint = 'rate_limited'
    else if (st === 'NOT_FOUND') e.kindHint = 'model_not_found'
    else if (st === 'PERMISSION_DENIED' || st === 'UNAUTHENTICATED' || /API key not valid|API_KEY_INVALID/i.test(e.message)) e.kindHint = 'auth'
    e.retryAfterMs = parseRetryAfter(r.headers.get('retry-after'))
    throw e
  }
  const cand = j && j.candidates && j.candidates[0]
  const text = cand && cand.content && Array.isArray(cand.content.parts) ? cand.content.parts.map((p) => p.text || '').join('') : ''
  if (cand && cand.finishReason === 'MAX_TOKENS') throw soft('The answer was cut off', 'truncated')
  if (!text.trim()) throw soft((j && j.promptFeedback && j.promptFeedback.blockReason) ? 'The request was blocked by the safety filter' : 'The provider returned an empty answer', 'empty')
  const u = j.usageMetadata
  return { text, usage: u ? { input: u.promptTokenCount, output: u.candidatesTokenCount } : null }
}

// ------------------------------------------------------------------------------------------------ Groq (OpenAI-style)
async function callGroq(entry, model, cred, req) {
  const caps = entry.caps || {}
  const body = { model, temperature: req.temperature, messages: [] }
  body[entry.maxTokensField || 'max_completion_tokens'] = Math.min(Number(caps.maxOut) || 4096, Number(req.maxOut) || Number(caps.maxOut) || 4096)
  let system = req.system || ''
  if (req.schema && caps.json === 'schema') body.response_format = { type: 'json_schema', json_schema: { name: 'result', strict: !!caps.strict, schema: toJsonSchema(req.schema, { strict: !!caps.strict }) } }
  else {
    body.response_format = { type: 'json_object' }
    if (req.schema) system += `${system ? '\n\n' : ''}Reply with one JSON object that follows this JSON Schema exactly:\n${JSON.stringify(toJsonSchema(req.schema))}`
  }
  system += `${system ? '\n\n' : ''}Reply with valid JSON only. No markdown, no commentary.`
  body.messages.push({ role: 'system', content: system }, { role: 'user', content: req.prompt })
  const { r, raw } = await http(`${String(entry.baseUrl).replace(/\/+$/, '')}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cred.key }, body: JSON.stringify(body) }, entry)
  const quota = readQuota(r.headers)
  const j = tryJson(raw)
  if (!r.ok) {
    const er = j && j.error
    const e = new Error((er && (er.message || er)) || raw.slice(0, 300) || `HTTP ${r.status}`)
    e.status = r.status; e.quota = quota; e.retryAfterMs = parseRetryAfter(r.headers.get('retry-after'))
    const code = er && er.code
    if (code === 'model_not_found' || code === 'model_decommissioned') e.kindHint = 'model_not_found'
    else if (code === 'invalid_api_key') e.kindHint = 'auth'
    else if (r.status === 413 && /per minute|rate limit|TPM/i.test(String(e.message))) e.kindHint = 'rate_limited'
    throw e
  }
  if (!j) throw soft('The provider returned a non-JSON response', 'bad_output')
  const choice = j.choices && j.choices[0]
  let text = choice && choice.message && choice.message.content
  if (Array.isArray(text)) text = text.map((p) => (p && p.text) || '').join('')
  if (choice && choice.finish_reason === 'length') throw soft('The answer was cut off (output limit reached)', 'truncated')
  if (typeof text !== 'string' || !text.trim()) throw soft('The provider returned an empty answer', 'empty')
  return { text: text.replace(/<think>[\s\S]*?<\/think>/gi, ''), quota, usage: j.usage ? { input: j.usage.prompt_tokens, output: j.usage.completion_tokens } : null }
}

// ------------------------------------------------------------------------------------------------ Cloudflare Workers AI (native /ai/run)
// Verified against developers.cloudflare.com/workers-ai (REST API and JSON mode pages):
//   POST {api}/accounts/{account_id}/ai/run/{model}    Authorization: Bearer {api token}
//   body: { messages, max_tokens, temperature, response_format: { type: "json_schema", json_schema: <the schema itself> } }
//   reply: { result: { response: <string, or an object in JSON mode> }, success, errors:[{code,message}], messages }
// NOT the OpenAI shape: json_schema is not wrapped in {name, strict, schema}, and the answer may arrive as an object.
const CF_CODES = { 3036: 'rate_limited', 3040: 'rate_limited', 5007: 'model_not_found', 3042: 'model_not_found', 5028: 'model_not_found', 5035: 'plan_required', 3023: 'forbidden', 5016: 'forbidden', 5018: 'forbidden', 3041: 'forbidden', 3007: 'timeout', 3008: 'timeout', 3006: 'bad_request', 5004: 'bad_request', 3003: 'bad_request', 10000: 'auth', 9109: 'auth', 9106: 'auth', 9107: 'auth' }
const acctCache = new Map()

function cfError(r, j, raw) {
  const er = j && Array.isArray(j.errors) && j.errors[0]
  const e = new Error((er && er.message) || raw.slice(0, 300) || `HTTP ${r.status}`)
  e.status = r.status
  if (er && er.code != null) { e.cfCode = er.code; if (CF_CODES[er.code]) e.kindHint = CF_CODES[er.code] }
  if (!e.kindHint && (r.status === 401 || r.status === 403) && /authenticat|unauthori[sz]ed|invalid.*token|permission/i.test(e.message)) e.kindHint = 'auth'
  e.retryAfterMs = parseRetryAfter(r.headers.get('retry-after'))
  return e
}

async function cloudflareAccount(registry, entry, cred) {
  if (cred.accountId) return cred.accountId
  const hit = acctCache.get(cred.id)
  if (hit) return hit
  // no Account ID entered: ask Cloudflare which account this token belongs to (works when the token may list accounts)
  const { r, raw } = await http(`${String(entry.baseUrl).replace(/\/+$/, '')}/accounts`, { headers: { Authorization: 'Bearer ' + cred.key } }, entry)
  const j = tryJson(raw)
  if (!r.ok) throw cfError(r, j, raw)
  const list = (j && Array.isArray(j.result) ? j.result : []).filter((a) => a && a.id)
  if (list.length === 1) { acctCache.set(cred.id, list[0].id); if (registry.setKeyAccount && !cred.env) registry.setKeyAccount(cred.id, list[0].id); return list[0].id }
  throw Object.assign(new Error(list.length ? 'This token can see several Cloudflare accounts. Delete the key and add it again with the Account ID.' : 'The Account ID is missing and could not be detected from this token. Delete the key and add it again with the Account ID (Cloudflare dashboard, Workers AI, "Use REST API").'), { kindHint: 'config' })
}

async function callCloudflare(registry, entry, model, cred, req) {
  if (!/^[@A-Za-z0-9._/-]+$/.test(model)) throw Object.assign(new Error('The Cloudflare model name is not valid.'), { kindHint: 'config' })
  const account = await cloudflareAccount(registry, entry, cred)
  const caps = entry.caps || {}
  let system = req.system || ''
  const body = { temperature: req.temperature, max_tokens: Math.min(Number(caps.maxOut) || 2048, Number(req.maxOut) || Number(caps.maxOut) || 2048), messages: [] }
  if (req.schema && caps.json === 'schema') body.response_format = { type: 'json_schema', json_schema: toJsonSchema(req.schema) }
  else if (req.schema) system += `${system ? '\n\n' : ''}Reply with one JSON object that follows this JSON Schema exactly:\n${JSON.stringify(toJsonSchema(req.schema))}`
  system += `${system ? '\n\n' : ''}Reply with valid JSON only. No markdown, no commentary.`
  body.messages.push({ role: 'system', content: system }, { role: 'user', content: req.prompt })
  const url = `${String(entry.baseUrl).replace(/\/+$/, '')}/accounts/${encodeURIComponent(account)}/ai/run/${model}`
  const { r, raw } = await http(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cred.key }, body: JSON.stringify(body) }, entry)
  const j = tryJson(raw)
  if (!r.ok || !j || j.success === false || (Array.isArray(j.errors) && j.errors.length && !j.result)) {
    if (r.ok && !j) throw soft('Cloudflare returned a non-JSON response', 'bad_output')
    const e = cfError(r, j, raw)
    if (r.ok) e.status = e.kindHint === 'rate_limited' ? 429 : 400
    throw e
  }
  const res = j.result || {}
  let out = res.response
  if (out == null && res.choices && res.choices[0] && res.choices[0].message) out = res.choices[0].message.content
  if (out == null && typeof res.output_text === 'string') out = res.output_text
  const text = out && typeof out === 'object' ? JSON.stringify(out) : typeof out === 'string' ? out : ''
  if (!text.trim()) throw soft('Cloudflare returned an empty answer', 'empty')
  const u = res.usage
  return { text: text.replace(/<think>[\s\S]*?<\/think>/gi, ''), usage: u ? { input: u.prompt_tokens, output: u.completion_tokens } : null }
}

// ------------------------------------------------------------------------------------------------ generic OpenAI-compatible (admin-added)
const callOpenAI = callGroq

async function call(registry, entry, model, cred, req) {
  switch (entry.kind) {
    case 'gemini': return callGemini(entry, model, cred, req)
    case 'groq': return callGroq(entry, model, cred, req)
    case 'cloudflare': return callCloudflare(registry, entry, model, cred, req)
    case 'openai': return callOpenAI(entry, model, cred, req)
    default: throw new Error('Unsupported provider kind: ' + entry.kind)
  }
}

/** What each adapter can really do: a capability flag in the registry cannot add what the adapter lacks. */
const ADAPTER_SUPPORTS = {
  gemini: { text: true, json: true, audio: true, live: true, multimodal: true },
  groq: { text: true, json: true, audio: false, live: false, multimodal: false },
  cloudflare: { text: true, json: true, audio: false, live: false, multimodal: false },
  openai: { text: true, json: true, audio: false, live: false, multimodal: false },
}

module.exports = { call, ADAPTER_SUPPORTS, withTimeout, CF_CODES }
