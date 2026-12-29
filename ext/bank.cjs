'use strict'
// Content bank: Reading passages, Listening exercises (script + audio) and Writing topics that the admin builds ahead of time.
// Students get one of these instantly (no AI wait) when their request can be served from stock. A custom subject, a topic the
// student has already seen, or an empty shelf falls through to the normal live AI generation, exactly as before.
//
// On disk (new files only):  <DATA_DIR>/bank/<kind>/<id>.json   (+ <id>.wav for listening)

const fs = require('fs')
const path = require('path')
const { cleanLine, pick, httpError, sendError } = require('./util.cjs')
const reading = require('./reading.cjs')
const listening = require('./listening.cjs')
const writing = require('./writing.cjs')

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data')
const BANK_DIR = process.env.BANK_DIR || path.join(DATA_DIR, 'bank')
const KINDS = ['reading', 'listening', 'writing']
const ID_RE = /^b-[a-z0-9]{6,24}$/
const MAX_PER_KIND = 300

const dirOf = (kind) => path.join(BANK_DIR, kind)
const jsonOf = (kind, id) => path.join(dirOf(kind), id + '.json')
const wavOf = (id) => path.join(dirOf('listening'), id + '.wav')

// ------------------------------------------------------------------ index (kept in memory; one process owns the folder)
let index = null // kind -> Map(id -> item)
const served = new Map() // id -> times given to students (spreads usage across items)
function load() {
  if (index) return index
  index = { reading: new Map(), listening: new Map(), writing: new Map() }
  for (const kind of KINDS) {
    let files = []
    try { files = fs.readdirSync(dirOf(kind)).filter((f) => f.endsWith('.json')) } catch { /* folder not created yet */ }
    for (const f of files) {
      try {
        const it = JSON.parse(fs.readFileSync(path.join(dirOf(kind), f), 'utf8'))
        if (it && ID_RE.test(it.id) && it.kind === kind) index[kind].set(it.id, it)
      } catch { /* skip a broken file */ }
    }
  }
  return index
}
function save(it) {
  fs.mkdirSync(dirOf(it.kind), { recursive: true })
  const f = jsonOf(it.kind, it.id), tmp = f + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(it)); fs.renameSync(tmp, f)
  load()[it.kind].set(it.id, it)
}
function remove(id) {
  for (const kind of KINDS) {
    const it = load()[kind].get(id)
    if (!it) continue
    try { fs.unlinkSync(jsonOf(kind, id)) } catch { /* already gone */ }
    if (kind === 'listening') try { fs.unlinkSync(wavOf(id)) } catch { /* already gone */ }
    load()[kind].delete(id); served.delete(id)
    return true
  }
  return false
}
const newId = () => 'b-' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36)
const norm = (t) => String(t || '').trim().toLowerCase()

// ------------------------------------------------------------------ which item a student gets next (same idea as Mock Test)
// One small file: per student, r = items finished in the current round { id: finishedAtMs }, n = lifetime finish counts.
const DONE_FILE = () => path.join(BANK_DIR, '_completions.json')
function readDone() { try { const j = JSON.parse(fs.readFileSync(DONE_FILE(), 'utf8')); return j && typeof j === 'object' ? j : {} } catch { return {} } }
function writeDone(d) { fs.mkdirSync(BANK_DIR, { recursive: true }); const tmp = DONE_FILE() + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(d)); fs.renameSync(tmp, DONE_FILE()) }
const mineOf = (d, username) => { const u = d[username] || {}; return { r: u.r || {}, n: u.n || {} } }
function recordDone(username, id) {
  if (!username) return false
  const kind = KINDS.find((k) => load()[k].has(id))
  if (!kind) return false
  const d = readDone(), u = mineOf(d, username)
  if (u.r[id]) return true // already counted in this round
  u.r[id] = Date.now(); u.n[id] = (u.n[id] || 0) + 1
  d[username] = u; writeDone(d)
  return true
}
/**
 * A random item this student has not finished. When they have finished every item that fits their request, a new round
 * starts (never the one they just did, if there is another). A recently seen title is skipped when something else is free.
 */
function choose(kind, test, excludeTitles, username) {
  const ex = new Set((excludeTitles || []).map(norm))
  const all = [...load()[kind].values()].filter(test)
  if (!all.length) return null
  const d = readDone(), u = mineOf(d, username)
  let pool = all.filter((it) => !u.r[it.id])
  if (!pool.length) {
    const last = all.map((it) => [it.id, u.r[it.id]]).sort((a, b) => b[1] - a[1])[0]
    pool = all.length > 1 ? all.filter((it) => it.id !== last[0]) : all
    for (const it of all) if (it.id !== last[0]) delete u.r[it.id] // a new round for this set; the one just finished stays marked
    d[username] = u; writeDone(d)
  }
  const fresh = pool.filter((it) => !ex.has(norm(it.title)))
  const it = pick(fresh.length ? fresh : pool)
  served.set(it.id, (served.get(it.id) || 0) + 1)
  return it
}
const titles = (a, n, len) => (Array.isArray(a) ? a : []).slice(0, n).map((t) => cleanLine(t, len)).filter(Boolean)

// ------------------------------------------------------------------ student side: serve from stock, else fall through
function readingServe(req, res, next) {
  try {
    const b = req.body || {}
    const want = cleanLine(b.topic, 40).toLowerCase()
    const topic = reading.TOPICS.includes(want) ? want : ''
    const it = choose('reading', (x) => !topic || x.topic === topic, titles(b.recentTitles, 40, 120), req.username)
    if (!it) return next()
    res.json({ ok: true, id: 'r-' + it.id, ...it.data })
  } catch { next() }
}

function writingServe(req, res, next) {
  try {
    const b = req.body || {}
    if (b.mode !== 'writing' || cleanLine(b.customPreference, 80)) return next() // a custom subject always goes to the AI
    const task = b.task === 1 || b.task === 2 ? b.task : (Math.random() < 0.8 ? 2 : 1)
    const it = choose('writing', (x) => x.data.task === task, titles(b.recent, 20, 140), req.username)
    if (!it) return next()
    res.json({ ok: true, ...it.data, id: 'w-' + it.id, custom: false })
  } catch { next() }
}

function listeningServe(ctx) {
  return (req, res, next) => {
    try {
      const b = req.body || {}
      const ctxKey = Object.prototype.hasOwnProperty.call(listening.CONTEXTS, b.context) ? b.context : 'everyday_conversation'
      const level = [1, 2, 3, 4].includes(Number(b.level)) ? Number(b.level) : 2
      const it = choose('listening', (x) => x.context === ctxKey && x.level === level && fs.existsSync(wavOf(x.id)), titles(b.recentTitles, 40, 120), req.username)
      if (!it) return next()
      listening.sweep()
      const id = `l-${Date.now().toString(36)}${Math.floor(Math.random() * 1e5).toString(36)}`
      const d = it.data
      listening.sessions.set(id, {
        username: req.username, created: Date.now(), context: ctxKey, level, title: d.title, speakers: d.speakers, lines: d.lines, questions: d.questions,
        audio: null, audioAt: 0, audioPromise: null, audioSeconds: it.seconds || 0, bankFile: wavOf(it.id), bankId: it.id,
      })
      res.json({
        ok: true, id, title: d.title, context: ctxKey, contextLabel: listening.CONTEXTS[ctxKey].label, level,
        speakers: d.speakers.map((s) => s.name), estimatedSeconds: it.seconds || Math.round(((d.words || 200) / 125) * 60),
        questions: d.questions.map((q) => ({ question: q.question, options: q.options })), label: listening.LABEL,
      })
    } catch (e) { ctx.log.warn('[bank] listening stock failed, generating live:', e && e.message); next() }
  }
}

// ------------------------------------------------------------------ admin side: build one item per request
/** Runs an existing Express handler without a real request and returns its JSON. */
async function callHandler(handler, body) {
  let status = 200, payload = null
  const res = { status(c) { status = c; return this }, set() { return this }, json(o) { payload = o; return this }, send(o) { payload = o; return this } }
  await handler({ body, username: '(bank)', role: 'admin', query: {}, params: {}, headers: {} }, res, () => { throw httpError(500, 'Unexpected route fallthrough.') })
  if (status >= 400 || !payload || payload.ok === false) throw httpError(status >= 400 ? status : 502, (payload && payload.error) || 'The AI could not build this item. Try again in a moment.')
  return payload
}

const finishedBy = () => { const c = {}; for (const u of Object.values(readDone())) for (const id of Object.keys((u && u.n) || {})) c[id] = (c[id] || 0) + 1; return c }
const view = (it, fin = {}) => {
  const size = it.kind === 'listening' ? (() => { try { return fs.statSync(wavOf(it.id)).size } catch { return 0 } })() : 0
  return { id: it.id, kind: it.kind, title: it.title, topic: it.topic || '', context: it.context || '', level: it.level || 0, task: it.kind === 'writing' ? it.data.task : 0, hasVisual: it.kind === 'writing' ? !!it.data.visual : undefined, created: it.created, bytes: size, served: served.get(it.id) || 0, completedBy: fin[it.id] || 0 }
}
function leastStocked(kind, values, key) {
  const n = Object.fromEntries(values.map((v) => [v, 0]))
  for (const it of load()[kind].values()) if (it[key] in n) n[it[key]]++
  const min = Math.min(...Object.values(n))
  return pick(values.filter((v) => n[v] === min))
}
const existingTitles = (kind, test) => [...load()[kind].values()].filter(test).map((x) => x.title)

async function buildOne(ctx, kind, p) {
  if (load()[kind].size >= MAX_PER_KIND) throw httpError(400, `The ${kind} shelf is full (${MAX_PER_KIND}). Delete some items first.`)
  if (kind === 'reading') {
    const topic = reading.TOPICS.includes(norm(p.topic)) ? norm(p.topic) : leastStocked('reading', reading.TOPICS, 'topic')
    const all = [...load().reading.values()].sort((a, b) => a.created - b.created).map((x) => x.title)
    const out = await callHandler(reading.handler(ctx), { topic, recentTitles: all.slice(-12), recentTopics: [] })
    const { ok, id, ...data } = out
    if ([...load().reading.values()].some((x) => norm(x.title) === norm(data.title))) throw httpError(502, 'The AI repeated an existing passage. Try again.')
    const it = { id: newId(), kind, created: Date.now(), title: data.title, topic: reading.TOPICS.includes(norm(data.topic)) ? norm(data.topic) : topic, data }
    it.topic = topic // the shelf it was built for
    save(it); return it
  }
  if (kind === 'writing') {
    const task = Number(p.task) === 1 || Number(p.task) === 2 ? Number(p.task) : (() => { const n = { 1: 0, 2: 0 }; for (const x of load().writing.values()) n[x.data.task]++; return n[1] < n[2] ? 1 : n[2] < n[1] ? 2 : pick([1, 2]) })()
    const recent = [...load().writing.values()].filter((x) => x.data.task === task).map((x) => x.title).slice(-6)
    const out = await callHandler(writing.topicHandler(ctx), { mode: 'writing', task, recent, visual: p.visual !== false && p.visual !== 'no' })
    if (writing.FALLBACK_TOPICS.some((f) => norm(f.title) === norm(out.title))) throw httpError(502, 'The AI did not answer, so only a built-in topic came back. Nothing was saved. Try again later.')
    if ([...load().writing.values()].some((x) => norm(x.title) === norm(out.title))) throw httpError(502, 'The AI repeated an existing topic. Try again.')
    const { ok, id, custom, ...data } = out
    const it = { id: newId(), kind, created: Date.now(), title: data.title, topic: data.category || '', data }
    save(it); return it
  }
  // listening
  const keys = Object.keys(listening.CONTEXTS)
  const ctxKey = keys.includes(p.context) ? p.context : leastStocked('listening', keys, 'context')
  const level = [1, 2, 3, 4].includes(Number(p.level)) ? Number(p.level) : leastStocked('listening', [1, 2, 3, 4], 'level')
  const recent = existingTitles('listening', (x) => x.context === ctxKey && x.level === level).slice(-10)
  const out = await callHandler(listening.generateHandler(ctx), { context: ctxKey, level, recentTitles: recent })
  const s = listening.sessions.get(out.id)
  if (!s) throw httpError(502, 'The exercise was lost before it could be saved. Try again.')
  try {
    const r = await listening.renderAudio(ctx, s)
    const id = newId()
    fs.mkdirSync(dirOf('listening'), { recursive: true })
    fs.writeFileSync(wavOf(id) + '.tmp', r.wavBuf); fs.renameSync(wavOf(id) + '.tmp', wavOf(id))
    const it = { id, kind, created: Date.now(), title: s.title, context: ctxKey, level, seconds: r.seconds, data: { title: s.title, speakers: s.speakers, lines: s.lines, questions: s.questions, words: s.lines.join(' ').split(/\s+/).length } }
    save(it); return it
  } finally { listening.sessions.delete(out.id) }
}

function register(ctx, mw) {
  const { app } = ctx
  // serve-from-stock sits BEFORE the AI limiter: a stock hit costs no AI call, so it must not use up the student's per-minute AI allowance
  app.post('/api/reading-generate', readingServe)
  app.post('/api/listening-generate', listeningServe(ctx))
  app.post('/api/generate-topic', (req, res, next) => {
    if (!req.body || req.body.mode !== 'writing') return next()
    ctx.requireAuth(req, res, () => ctx.requireAccess(req, res, () => writingServe(req, res, next)))
  })

  // The screens call this when a student really finishes an item (passage quiz done, listening answers sent, essay checked).
  // Ids that did not come from the bank (live AI items) are accepted and ignored.
  app.post('/api/bank/complete', ctx.requireAuth, (req, res) => {
    const raw = String((req.body || {}).id || '')
    let bankId = null
    if (/^[rw]-b-[a-z0-9]{6,24}$/.test(raw)) bankId = raw.slice(2)
    else if (/^l-[a-z0-9]{4,40}$/.test(raw)) { const sess = listening.sessions.get(raw); if (sess && sess.username === req.username && sess.bankId) bankId = sess.bankId }
    res.json({ ok: true, counted: bankId ? recordDone(req.username, bankId) : false })
  })

  const adminOnly = (req, res, next) => (req.role === 'admin' ? next() : res.status(403).json({ ok: false, error: 'Admin only.' }))
  app.use('/api/bank-admin', ctx.requireAuth, adminOnly)
  app.get('/api/bank-admin', (_req, res) => {
    const fin = finishedBy()
    const items = KINDS.flatMap((k) => [...load()[k].values()]).sort((a, b) => b.created - a.created).map((x) => view(x, fin))
    res.json({ ok: true, items, contexts: Object.fromEntries(Object.entries(listening.CONTEXTS).map(([k, v]) => [k, v.label])), topics: reading.TOPICS, max: MAX_PER_KIND })
  })
  app.post('/api/bank-admin/build', async (req, res) => {
    try {
      const b = req.body || {}
      if (!KINDS.includes(b.kind)) throw httpError(400, 'Unknown kind.')
      const it = await buildOne(ctx, b.kind, b)
      res.json({ ok: true, item: view(it) })
    } catch (err) { sendError(res, err, ctx.log) }
  })
  // Add a chart/diagram to an OLD Task 1 topic that was built without one (one AI call; the written description is rebuilt from the chart data)
  app.post('/api/bank-admin/:id/visual', async (req, res) => {
    try {
      if (!ID_RE.test(String(req.params.id))) throw httpError(400, 'Bad id.')
      const it = load().writing.get(req.params.id)
      if (!it) throw httpError(404, 'Writing topic not found.')
      if (it.data.task !== 1) throw httpError(400, 'Only Task 1 topics can have a chart.')
      if (it.data.visual) return res.json({ ok: true, item: view(it), already: true })
      const r = await writing.visualForExisting(ctx, { title: it.data.title, dataDescription: it.data.dataDescription })
      it.data = { ...it.data, visual: r.vis, dataDescription: r.description }
      save(it)
      res.json({ ok: true, item: view(it) })
    } catch (err) { sendError(res, err, ctx.log) }
  })
  app.delete('/api/bank-admin/:id', (req, res) => {
    if (!ID_RE.test(String(req.params.id))) return res.status(400).json({ ok: false, error: 'Bad id.' })
    return remove(req.params.id) ? res.json({ ok: true }) : res.status(404).json({ ok: false, error: 'Not found.' })
  })
}

module.exports = { register, _reset() { index = null; served.clear() } }
