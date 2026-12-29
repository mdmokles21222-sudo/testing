'use strict'
// New features, kept out of the big bundled server.cjs so they stay readable and testable.
// server.cjs calls register() once and live() for every /live connection.
//
// Added endpoints (all behind the same requireAuth + requireAccess as /api/chat):
//   POST /api/generate-topic   (only when body.mode === "writing"; every other call falls through to the old handler)
//   POST /api/writing-eval
//   POST /api/reading-generate
//   POST /api/listening-generate
//   GET  /api/listening-audio/:id
//   POST /api/listening-eval
//   GET  /api/live-voices
//   POST /api/tts              (hardened: length cap + voice whitelist + preview cache; same response shape)

const { Limiter, limitMiddleware, cleanText } = require('./util.cjs')
const voices = require('./voices.cjs')
const writing = require('./writing.cjs')
const reading = require('./reading.cjs')
const listening = require('./listening.cjs')
const mock = require('./mock.cjs')
const vocab = require('./vocab.cjs')
const wordtts = require('./wordtts.cjs')
const bank = require('./bank.cjs')
const { createRouter } = require('./ai/router.cjs')
const aiAdmin = require('./ai/admin.cjs')
const { createMonitor } = require('./ai/monitor.cjs')

const LIVE_MODEL = process.env.LIVE_MODEL || 'gemini-3.1-flash-live-preview'
const TTS_MAX_CHARS = 800
const NEW_PATHS = ['/api/writing-eval', '/api/reading-generate', '/api/listening-generate', '/api/listening-audio', '/api/listening-eval', '/api/live-voices', '/api/vocab', '/api/word-tts', '/api/mock', '/api/ai-admin']

function register(ctx) {
  const { app, requireAuth, requireAccess } = ctx
  ctx.log = ctx.log || console

  // same guard as the old AI endpoints
  app.use(NEW_PATHS, requireAuth, requireAccess)

  // per-user limits (in memory, nothing to clean up)
  const aiLimit = limitMiddleware(new Limiter(Number(process.env.AI_CALLS_PER_MIN) || 10, 60 * 1000), 'AI')
  const ttsLimit = limitMiddleware(new Limiter(10, 60 * 1000), 'voice')
  const audioGen = new Limiter(Number(process.env.AUDIO_RENDERS_PER_5MIN) || 5, 5 * 60 * 1000)

  // every text-AI call goes through the provider router (primary provider first, automatic failover to any compatible one)
  try { ctx.ai = createRouter(ctx); ctx.aiMonitor = createMonitor(ctx, ctx.ai); aiAdmin.register(ctx, ctx.ai, ctx.aiMonitor); ctx.aiMonitor.start() } catch (e) { ctx.log.error('[ext] provider router unavailable, using Gemini directly:', e) }

  // pre-built content (Reading, Listening, Writing topics) is tried first; anything it cannot serve continues to the live AI handlers below
  bank.register(ctx)

  // ---- writing topic: only mode "writing" is handled here, the rest goes on to the old cue-card handler
  const topic = writing.topicHandler(ctx)
  app.post('/api/generate-topic', (req, res, next) => {
    if (!req.body || req.body.mode !== 'writing') return next()
    aiLimit(req, res, () => topic(req, res, next))
  })

  app.post('/api/writing-eval', aiLimit, writing.evalHandler(ctx))
  app.post('/api/reading-generate', aiLimit, reading.handler(ctx))
  app.post('/api/listening-generate', aiLimit, listening.generateHandler(ctx))
  app.get('/api/listening-audio/:id', listening.audioHandler(ctx, (u) => audioGen.take(u)))
  app.post('/api/listening-eval', listening.evalHandler(ctx))

  app.get('/api/live-voices', (_req, res) => res.json({ ok: true, voices: voices.publicProfiles(), previewText: voices.PREVIEW_TEXT }))

  // ---- /api/tts: validate, then hand over to the existing handler (same response format)
  const previewCache = new Map() // profile id -> response payload
  app.post('/api/tts', ttsLimit, (req, res, next) => {
    const b = req.body || {}
    if (typeof b.preview === 'string') {
      const p = voices.PROFILES[b.preview.trim().toLowerCase()]
      if (!p || p.hidden) return res.status(400).json({ ok: false, error: 'Unknown voice.' })
      const hit = previewCache.get(p.id)
      if (hit) return res.json(hit)
      const json = res.json.bind(res)
      res.json = (payload) => {
        if (payload && payload.audio && !payload.fallback) previewCache.set(p.id, payload) // 5 profiles max, ~100 KB each
        return json(payload)
      }
      req.body = { text: p.preview || voices.PREVIEW_TEXT, voice: p.voiceName }
      return next()
    }
    const text = cleanText(b.text, TTS_MAX_CHARS + 1)
    if (!text) return res.status(400).json({ ok: false, error: 'No text to speak.' })
    if (text.length > TTS_MAX_CHARS) return res.status(400).json({ ok: false, error: `Text is too long (max ${TTS_MAX_CHARS} characters).` })
    req.body = { text, voice: voices.normalizeVoiceName(b.voice) }
    next()
  })

  app.post('/api/vocab/lookup', aiLimit, vocab.handler(ctx))
  app.post('/api/word-tts', ttsLimit, wordtts.handler(ctx)) // word pronunciation: Cloudflare / Groq, never Gemini
  mock.register(ctx, { aiLimit })
  require('./offers.cjs').register(ctx)
  require('./share.cjs').register(ctx)

  ctx.log.log('[ext] Writing, Reading, Listening, Mock Test, content bank and voice-profile endpoints ready')
}

/** Used by the /live handler. Unknown or missing voice => the original behaviour (Kore + original instruction). */
function live(requestUrl, baseInstruction) {
  let id = ''
  try { id = new URL(requestUrl || '', 'http://localhost').searchParams.get('voice') || '' } catch { /* ignore */ }
  const profile = voices.resolveProfile(id)
  let systemInstruction = voices.buildInstruction(baseInstruction, profile)
  if (profile.id === 'examiner') {
    let mockId = ''
    try { mockId = new URL(requestUrl || '', 'http://localhost').searchParams.get('mock') || '' } catch { /* ignore */ }
    systemInstruction += mock.examinerAddendum(mockId)
  }
  return { id: profile.id, model: LIVE_MODEL, voiceName: profile.voiceName, systemInstruction }
}

module.exports = { reservePromo: require('./offers.cjs').reserve, register, live, NEW_PATHS }
