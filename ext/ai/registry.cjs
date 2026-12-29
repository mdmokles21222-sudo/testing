'use strict'
// Provider registry + universal credential list.
//
// Three built-in providers (Groq, Cloudflare Workers AI, Gemini). Any number of API keys per provider. Task
// preferences, key status, health, usage and activity are saved on disk so they survive a restart.
//
// Files (new runtime files in the data folder, mode 0600):
//   ai-credentials.json  the API keys, each one ENCRYPTED (see vault.cjs)
//   ai-state.json        everything else (no secrets): task preferences, key test results, cooldowns, usage, activity
// Gemini keys are the exception: they stay in the server's own key store (data/config.json) because Live Voice and
// the original endpoints read them from there. They are shown and managed here through hooks.

const path = require('path')
const crypto = require('crypto')
const { JsonStore } = require('./store.cjs')
const vault = require('./vault.cjs')

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data')

/**
 * What each job needs. estOut is MY ESTIMATE of the largest answer in tokens (only used to check that a provider's
 * output limit and context window are big enough). routed:false = needs audio, so a text provider can never stand in.
 */
const TASKS = {
  writing_eval:        { label: 'Writing Evaluation', structured: true, estOut: 3000, cacheable: true },
  grammar_correction:  { label: 'Grammar Checking', structured: true, estOut: 2000, cacheable: true, reserved: true, note: 'Ready, but no screen uses it yet.' },
  question_generation: { label: 'Reading Questions', structured: true, estOut: 3500 },
  script_generation:   { label: 'Listening Scripts and Questions', structured: true, estOut: 3000 },
  topic_generation:    { label: 'Writing Topics', structured: true, estOut: 900 },
  speaking_prompts:    { label: 'Speaking Question Sets (Mock Test)', structured: true, estOut: 1500 },
  speaking_eval:       { label: 'Speaking Evaluation and Transcript Analysis', structured: true, estOut: 2500, cacheable: true },
  live_voice:          { label: 'Live Voice Conversation and Responses', routed: false, needs: { audio: true, live: true } },
  listening_tts:       { label: 'Voice Generation (Listening Audio)', routed: false, needs: { audio: true } },
}

const GEMINI_CAPS = { json: 'schema', strict: false, ctx: 1000000, maxOut: 8192, stream: true, audio: true, multimodal: true, live: true }
// Models the Cloudflare JSON-mode page lists. Any other model gets "JSON object + local check".
const CF_JSON_MODELS = ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3-8b-instruct', '@cf/meta/llama-3.1-8b-instruct', '@hf/nousresearch/hermes-2-pro-mistral-7b', '@hf/thebloke/deepseek-coder-6.7b-instruct-awq', '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b']
const CHAIN = ['groq', 'cloudflare', 'gemini'] // text order: Groq, then Cloudflare, then Gemini as the last fallback

function builtins() {
  const cfModel = process.env.CLOUDFLARE_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast'
  return [
    { id: 'groq', label: 'Groq', family: 'groq', kind: 'groq', baseUrl: process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1', model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b', maxTokensField: 'max_completion_tokens', caps: { json: 'schema', strict: true, ctx: 128000, maxOut: 8192, stream: true, audio: false, multimodal: false, live: false }, costTier: 1, rpm: 0, timeoutMs: 60000, cooldown: { rateLimited: 30, unavailable: 15, auth: 600 } },
    { id: 'cloudflare', label: 'Cloudflare', family: 'cloudflare', kind: 'cloudflare', baseUrl: process.env.CLOUDFLARE_BASE_URL || 'https://api.cloudflare.com/client/v4', model: cfModel, caps: { json: CF_JSON_MODELS.includes(cfModel) ? 'schema' : 'object', strict: false, ctx: 24000, maxOut: 4096, stream: true, audio: false, multimodal: false, live: false }, costTier: 1, rpm: 0, timeoutMs: 60000, cooldown: { rateLimited: 60, unavailable: 20, auth: 600 } },
    { id: 'gemini', label: 'Gemini', family: 'gemini', kind: 'gemini', models: null, caps: { ...GEMINI_CAPS }, costTier: 1, rpm: 0, timeoutMs: 120000, cooldown: { rateLimited: 30, unavailable: 15, auth: 60 } },
  ]
}

const PREFIX = /^(gsk_|AIza|AQ\.|cfut_|sk-)/
const maskKey = (k) => (k ? (String(k).match(PREFIX) || [''])[0] + '••••' + String(k).slice(-4) : '')
const newId = () => crypto.randomBytes(6).toString('hex')

class Registry {
  constructor({ dir = DATA_DIR, hooks = {} } = {}) {
    this.hooks = hooks
    this.creds = new JsonStore(path.join(dir, 'ai-credentials.json'), { version: 1, items: [] })
    this.state = new JsonStore(path.join(dir, 'ai-state.json'), { version: 2 })
    const s = this.state.data
    for (const k of ['providers', 'tasks', 'credStatus', 'usage', 'health']) if (!s[k] || typeof s[k] !== 'object') s[k] = {}
    for (const k of ['activity', 'recent']) if (!Array.isArray(s[k])) s[k] = []
    if (!Array.isArray(this.creds.data.items)) this.creds.data.items = []
    this.custom = Object.values(s.providers).filter((p) => p && p.custom)
  }

  // ---------------------------------------------------------------- providers
  list() {
    const base = builtins().map((b) => ({ ...b, enabled: (this.state.data.providers[b.id] || {}).enabled !== false }))
    return [...base, ...this.custom.map((c) => ({ ...c, enabled: c.enabled !== false }))]
  }
  get(id) { return this.list().find((e) => e.id === id) || null }
  modelsOf(e) { return e.kind === 'gemini' ? (Array.isArray(e.models) && e.models.length ? e.models : require('../util.cjs').MODELS) : [e.model] }
  setProviderEnabled(id, on) {
    if (!this.get(id)) throw new Error('Unknown provider.')
    this.state.data.providers[id] = { ...(this.state.data.providers[id] || {}), enabled: !!on }
    this.state.touch()
  }

  // ---------------------------------------------------------------- credentials
  /** Every key record, enabled or not, with the secret (server side only). */
  allCredentials() {
    const out = []
    for (const it of this.creds.data.items) {
      const key = vault.decrypt(it.enc)
      out.push({ id: it.id, provider: it.provider, label: it.label, key: key || '', unreadable: !key, accountId: it.accountId || '', enabled: it.enabled !== false, createdAt: it.createdAt })
    }
    if (process.env.GROQ_API_KEY) out.push({ id: 'env-groq', provider: 'groq', label: 'From server settings', key: process.env.GROQ_API_KEY, accountId: '', enabled: true, env: true })
    if (process.env.CLOUDFLARE_API_TOKEN) out.push({ id: 'env-cloudflare', provider: 'cloudflare', label: 'From server settings', key: process.env.CLOUDFLARE_API_TOKEN, accountId: process.env.CLOUDFLARE_ACCOUNT_ID || '', enabled: true, env: true })
    if (this.hooks.gemini) {
      for (const k of this.hooks.gemini.list()) out.push({ id: k.id, provider: 'gemini', label: k.label, key: k.key, accountId: '', enabled: k.enabled !== false, createdAt: k.addedAt })
    }
    return out
  }
  credential(id) { return this.allCredentials().find((c) => c.id === id) || null }
  /** Keys the router may use for a provider right now. */
  credentialsOf(e) { return this.allCredentials().filter((c) => c.provider === e.id && c.enabled && c.key) }
  configured(e) { return e.enabled && this.credentialsOf(e).length > 0 }

  addKey({ provider, label, key, accountId }) {
    const e = this.get(provider)
    if (!e) throw new Error('Choose Groq, Cloudflare or Gemini.')
    key = String(key || '').trim()
    if (key.length < 8 || key.length > 400 || /\s/.test(key)) throw new Error('That does not look like an API key.')
    if (this.allCredentials().some((c) => c.provider === provider && c.key === key)) throw new Error('That key is already added.')
    const n = this.allCredentials().filter((c) => c.provider === provider).length + 1
    label = String(label || '').trim().slice(0, 40) || `${e.label} account ${n}`
    accountId = String(accountId || '').trim().slice(0, 64)
    if (accountId && !/^[A-Za-z0-9_-]{6,64}$/.test(accountId)) throw new Error('The Account ID looks wrong. It is the long code from the Cloudflare dashboard.')
    if (provider === 'gemini' && this.hooks.gemini) {
      const id = this.hooks.gemini.add(label, key)
      this.activity('key_added', { provider, label })
      return id
    }
    const id = newId()
    this.creds.data.items.push({ id, provider, label, enc: vault.encrypt(key), accountId: provider === 'cloudflare' ? accountId : '', enabled: true, createdAt: new Date().toISOString() })
    this.creds.touch()
    this.activity('key_added', { provider, label })
    return id
  }
  setKeyEnabled(id, on) {
    const c = this.credential(id)
    if (!c) throw new Error('Key not found.')
    if (c.env) throw new Error('This key comes from the server settings. Remove it there.')
    if (c.provider === 'gemini' && this.hooks.gemini) this.hooks.gemini.setEnabled(id, !!on)
    else { this.creds.data.items.find((x) => x.id === id).enabled = !!on; this.creds.touch() }
    this.activity(on ? 'key_enabled' : 'key_disabled', { provider: c.provider, label: c.label })
  }
  setKeyAccount(id, accountId) {
    const it = this.creds.data.items.find((x) => x.id === id)
    if (it) { it.accountId = String(accountId || '').trim().slice(0, 64); this.creds.touch() }
  }
  removeKey(id) {
    const c = this.credential(id)
    if (!c) throw new Error('Key not found.')
    if (c.env) throw new Error('This key comes from the server settings. Remove it there.')
    if (c.provider === 'gemini' && this.hooks.gemini) this.hooks.gemini.remove(id)
    else this.creds.data.items = this.creds.data.items.filter((x) => x.id !== id)
    delete this.state.data.credStatus[id]
    this.creds.touch(); this.state.touch()
    this.activity('key_removed', { provider: c.provider, label: c.label })
  }
  setKeyStatus(id, st) { this.state.data.credStatus[id] = { ...st, testedAt: Date.now() }; this.state.touch() }
  keyStatus(id) { return this.state.data.credStatus[id] || null }

  // ---------------------------------------------------------------- tasks
  /** The order a text job tries providers in (default Groq, Cloudflare, Gemini). Saved orders are repaired: unknown ids dropped, missing ones added at the end. */
  taskConfig(taskId) {
    const t = TASKS[taskId]
    if (t && t.routed === false) return { primary: 'gemini', fallbacks: [], order: ['gemini'] }
    const saved = this.state.data.tasks[taskId] || {}
    const want = Array.isArray(saved.order) ? saved.order : saved.primary ? [saved.primary] : []
    const order = []
    for (const id of [...want, ...CHAIN]) if (this.get(id) && !order.includes(id)) order.push(id)
    for (const e of this.list()) if (!order.includes(e.id)) order.push(e.id)
    return { primary: order[0], fallbacks: order.slice(1), order }
  }
  /** `choice` is a full or partial order (array of provider ids) or, for older callers, just the first choice. */
  setTask(taskId, choice) {
    const t = TASKS[taskId]
    if (!t) throw new Error('Unknown task.')
    if (t.routed === false) throw new Error('Voice jobs are fixed to Gemini: they need live audio, which text providers cannot do.')
    const list = Array.isArray(choice) ? choice : [choice]
    if (!list.length || list.length > 12) throw new Error('Pick at least one provider.')
    const order = []
    for (const id of list) {
      if (!this.get(id)) throw new Error('Unknown provider.')
      if (order.includes(id)) throw new Error('Each provider can be used once in the order.')
      order.push(id)
    }
    this.state.data.tasks[taskId] = { order, primary: order[0] }
    this.state.touch()
    this.activity('preference_changed', { task: taskId, provider: order[0], order })
  }

  // ---------------------------------------------------------------- activity + usage (persistent)
  activity(type, data = {}) {
    const a = this.state.data.activity
    a.push({ t: Date.now(), type, ...data })
    if (a.length > 400) a.splice(0, a.length - 400)
    this.state.touch()
  }
  recent(data) {
    const r = this.state.data.recent
    r.push({ t: Date.now(), type: 'task_ok', ...data })
    if (r.length > 80) r.splice(0, r.length - 80)
    this.state.touch()
  }
  usage(provider, credId, ok) {
    const day = new Date().toISOString().slice(0, 10)
    const u = this.state.data.usage
    const d = (u[day] = u[day] || {})
    const p = (d[provider] = d[provider] || { ok: 0, fail: 0 })
    ok ? p.ok++ : p.fail++
    const keys = Object.keys(u).sort()
    while (keys.length > 31) delete u[keys.shift()]
    this.state.touch()
  }
  health() { return this.state.data.health }
  close() { this.creds.close(); this.state.close() }
}

module.exports = { Registry, TASKS, CHAIN, CF_JSON_MODELS, maskKey }
