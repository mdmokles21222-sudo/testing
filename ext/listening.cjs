'use strict'
const { cleanText, cleanLine, countWords, pick, shuffle, generateJson, sendError, httpError } = require('./util.cjs')
const wav = require('./wav.cjs')

const TTS_MODELS = (process.env.TTS_MODELS || 'gemini-3.1-flash-tts-preview,gemini-3.8-flash-tts')
  .split(',').map((s) => s.trim()).filter(Boolean)
const OUT_RATE = 16000                 // speech is fine at 16 kHz and the file is 1/3 smaller than 24 kHz
const LABEL = 'AI-generated practice audio - not an official IELTS recording'

const CONTEXTS = {
  everyday_conversation: { label: 'Everyday conversation', speakers: 2, brief: 'two people talking about a normal daily situation (plans, a problem at home, shopping, a small favour)' },
  university_discussion: { label: 'University discussion', speakers: 2, brief: 'a student and a tutor (or two students) discussing an assignment, a schedule or a study problem' },
  travel: { label: 'Travel', speakers: 2, brief: 'a traveller and a staff member (hotel, station, airport, tour office) sorting out details' },
  academic_lecture: { label: 'Academic lecture', speakers: 1, brief: 'a short lecture by one lecturer on a clear academic topic, with signposting language' },
  announcement: { label: 'Announcement', speakers: 1, brief: 'a public announcement or recorded message (station, museum, college, event) with details to catch' },
  ielts_section: { label: 'IELTS-style section', speakers: 0, brief: '' },
}
const IELTS_SECTIONS = [
  { speakers: 2, brief: 'IELTS Section 1 style: a phone call or desk conversation to book or ask about something, with names, numbers, dates and prices' },
  { speakers: 1, brief: 'IELTS Section 2 style: one person giving information about a place, event or service' },
  { speakers: 2, brief: 'IELTS Section 3 style: two students discussing a course project and deciding what to do' },
  { speakers: 1, brief: 'IELTS Section 4 style: a short academic talk on one topic' },
]
const LEVELS = {
  1: { words: '120 to 170', questions: 5, style: 'very simple words, short sentences, slow clear delivery, details repeated once' },
  2: { words: '180 to 250', questions: 5, style: 'simple everyday English with a few common phrasal verbs, one small change of plan' },
  3: { words: '260 to 340', questions: 6, style: 'natural speed language, some distractors (a detail is corrected or changed), moderate vocabulary' },
  4: { words: '340 to 440', questions: 7, style: 'near-exam difficulty, paraphrase between speech and questions, opinions and distractors' },
}
const FEMALE = ['Sulafat', 'Leda', 'Despina', 'Vindemiatrix']
const MALE = ['Umbriel', 'Iapetus', 'Schedar', 'Achird']

// --------------------------------------------------------------- in-memory stores (small, time-limited)
const SCRIPT_TTL = 90 * 60 * 1000
const AUDIO_TTL = 30 * 60 * 1000
const MAX_SCRIPTS = 60
const MAX_AUDIO_BYTES = 40 * 1024 * 1024
const sessions = new Map() // id -> { username, created, data..., audio: Buffer|null, audioAt, audioPromise }

function sweep() {
  const now = Date.now()
  for (const [id, s] of sessions) {
    if (now - s.created > SCRIPT_TTL) sessions.delete(id)
    else if (s.audio && now - s.audioAt > AUDIO_TTL) { s.audio = null }
  }
  while (sessions.size > MAX_SCRIPTS) sessions.delete(sessions.keys().next().value)
  // keep only the latest audio per user, then enforce a global byte budget (oldest first)
  const latest = new Map()
  for (const [id, s] of sessions) if (s.audio) {
    const prev = latest.get(s.username)
    if (!prev || sessions.get(prev).audioAt < s.audioAt) { if (prev) sessions.get(prev).audio = null; latest.set(s.username, id) } else s.audio = null
  }
  let total = 0
  const withAudio = [...sessions.values()].filter((s) => s.audio).sort((a, b) => b.audioAt - a.audioAt)
  for (const s of withAudio) { total += s.audio.length; if (total > MAX_AUDIO_BYTES) s.audio = null }
}

// at most 2 audio renders at once on the whole server; a few may wait
let running = 0
const waiting = []
async function withSlot(fn) {
  if (running >= 2) {
    if (waiting.length >= 6) throw httpError(503, 'The audio studio is busy right now. Please try again in a minute.')
    await new Promise((r) => waiting.push(r))
  }
  running++
  try { return await fn() } finally { running--; const next = waiting.shift(); if (next) next() }
}

// --------------------------------------------------------------- script generation
const schema = (Type) => ({
  type: Type.OBJECT,
  properties: {
    title: { type: Type.STRING },
    speakers: { type: Type.ARRAY, items: { type: Type.OBJECT, properties: { name: { type: Type.STRING }, gender: { type: Type.STRING } }, required: ['name', 'gender'] } },
    lines: { type: Type.ARRAY, items: { type: Type.OBJECT, properties: { speaker: { type: Type.STRING }, text: { type: Type.STRING } }, required: ['speaker', 'text'] } },
    questions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          question: { type: Type.STRING },
          options: { type: Type.ARRAY, items: { type: Type.STRING } },
          answerIndex: { type: Type.INTEGER },
          explanation: { type: Type.STRING },
          evidenceLine: { type: Type.INTEGER },
        },
        required: ['question', 'options', 'answerIndex', 'explanation'],
      },
    },
  },
  required: ['title', 'speakers', 'lines', 'questions'],
})

function validateScript(o, { maxSpeakers, minQuestions }) {
  const title = cleanLine(o.title, 100)
  const speakers = []
  for (const s of Array.isArray(o.speakers) ? o.speakers : []) {
    const name = cleanLine(s && s.name, 20)
    if (!/^[A-Za-z][A-Za-z.'-]{0,18}$/.test(name) || speakers.some((x) => x.name === name)) continue
    speakers.push({ name, gender: /^f/i.test(String(s.gender)) ? 'female' : 'male' })
  }
  if (!speakers.length || speakers.length > 2) throw new Error('invalid speakers (need 1 or 2)')
  if (maxSpeakers && speakers.length > maxSpeakers) throw new Error('invalid speakers (too many)')
  const names = new Set(speakers.map((s) => s.name))
  const lines = []
  for (const l of Array.isArray(o.lines) ? o.lines : []) {
    const speaker = cleanLine(l && l.speaker, 20)
    const text = cleanText(l && l.text, 700).replace(/\s*\n+\s*/g, ' ')
    if (!names.has(speaker) || text.length < 2) continue
    lines.push({ speaker, text })
  }
  const words = lines.reduce((n, l) => n + countWords(l.text), 0)
  if (lines.length < 2 || words < 90) throw new Error('script too short')
  if (words > 560) throw new Error('script too long')

  const questions = []
  for (const q of Array.isArray(o.questions) ? o.questions : []) {
    const question = cleanLine(q && q.question, 240)
    const options = (Array.isArray(q && q.options) ? q.options : []).map((x) => cleanLine(x, 160)).filter(Boolean)
    const ai = Number(q && q.answerIndex)
    if (!question || options.length < 3 || options.length > 4 || !Number.isInteger(ai) || ai < 0 || ai >= options.length) continue
    if (new Set(options.map((x) => x.toLowerCase())).size !== options.length) continue
    const order = shuffle(options.map((_, i) => i))
    const ev = Number(q.evidenceLine)
    questions.push({
      question,
      options: order.map((i) => options[i]),
      answerIndex: order.indexOf(ai),
      explanation: cleanLine(q.explanation, 360),
      evidenceLine: Number.isInteger(ev) && ev >= 0 && ev < lines.length ? ev : null,
    })
    if (questions.length >= 8) break
  }
  if (questions.length < minQuestions) throw new Error('invalid questions (too few usable)')
  return { title, speakers, lines, words, questions }
}

function generateHandler(ctx) {
  return async (req, res) => {
    try {
      const b = req.body || {}
      const ctxKey = Object.prototype.hasOwnProperty.call(CONTEXTS, b.context) ? b.context : 'everyday_conversation'
      const level = [1, 2, 3, 4].includes(Number(b.level)) ? Number(b.level) : 2
      const recentTitles = (Array.isArray(b.recentTitles) ? b.recentTitles : []).slice(0, 10).map((t) => cleanLine(t, 100)).filter(Boolean)
      let spec = CONTEXTS[ctxKey]
      if (ctxKey === 'ielts_section') spec = { ...spec, ...pick(IELTS_SECTIONS) }
      const L = LEVELS[level]

      const prompt = `Write a listening practice script for an English learner.
Situation: ${spec.brief}.
Number of speakers: ${spec.speakers} (${spec.speakers === 1 ? 'a single speaker, every line has the same speaker' : 'exactly two speakers with different names and one clearly female, one clearly male'}).
Difficulty level ${level} of 4: ${L.style}. Script length: ${L.words} words in total.
${recentTitles.length ? `Avoid these recent titles/subjects: ${recentTitles.map((t) => `"${t}"`).join('; ')}.` : ''}

Rules:
- speakers: names are one simple first name each (letters only, e.g. "Anna"), plus gender "female" or "male". For a lecture or announcement use one name like "Lecturer" or "Announcer".
- lines: the spoken text only, in order. No stage directions, no brackets, no sound effects, no speaker names inside the text. Write numbers, times and prices the way people say them (for example "twelve fifty").
- questions: ${L.questions} multiple-choice questions in the order the answers appear in the audio. Each has 3 or 4 different options, answerIndex (0-based), a one-sentence explanation that says what the speaker said and why the other choices are wrong, and evidenceLine (the 0-based index of the line that contains the answer).
- Questions must be answerable only by listening to the script. Do not copy the exact words of the answer into the question.
Return JSON only.`

      const data = await generateJson(ctx, {
        task: 'script_generation',
        prompt, schema: schema(ctx.Type), temperature: 0.9,
        validate: (o) => validateScript(o, { maxSpeakers: spec.speakers || 2, minQuestions: Math.min(5, L.questions) }),
      })

      sweep()
      const id = `l-${Date.now().toString(36)}${Math.floor(Math.random() * 1e5).toString(36)}`
      sessions.set(id, {
        username: req.username, created: Date.now(), context: ctxKey, level,
        title: data.title, speakers: data.speakers, lines: data.lines, questions: data.questions,
        audio: null, audioAt: 0, audioPromise: null, audioSeconds: 0,
      })
      res.json({
        ok: true, id, title: data.title, context: ctxKey, contextLabel: CONTEXTS[ctxKey].label, level,
        speakers: data.speakers.map((s) => s.name),
        estimatedSeconds: Math.round((data.words / 125) * 60),
        questions: data.questions.map((q) => ({ question: q.question, options: q.options })), // no answers, no transcript
        label: LABEL,
      })
    } catch (err) { sendError(res, err, ctx.log) }
  }
}

// --------------------------------------------------------------- audio rendering
function assignVoices(speakers, context) {
  const map = {}
  const usedF = [], usedM = []
  for (const s of speakers) {
    const pool = s.gender === 'female' ? FEMALE : MALE
    const used = s.gender === 'female' ? usedF : usedM
    let v = pool.find((x) => !used.includes(x)) || pool[0]
    if (speakers.length === 1) v = context === 'academic_lecture' ? (s.gender === 'female' ? 'Gacrux' : 'Sadaltager') : (s.gender === 'female' ? 'Erinome' : 'Iapetus')
    used.push(v)
    map[s.name] = v
  }
  return map
}

function chunkLines(lines, maxChars = 1100) {
  const chunks = []
  let cur = [], size = 0
  for (const l of lines) {
    if (cur.length && size + l.text.length > maxChars) { chunks.push(cur); cur = []; size = 0 }
    cur.push(l); size += l.text.length + l.speaker.length + 3
  }
  if (cur.length) chunks.push(cur)
  return chunks
}

function extractAudio(response) {
  const parts = response && response.candidates && response.candidates[0] && response.candidates[0].content && response.candidates[0].content.parts
  const p = Array.isArray(parts) && parts.find((x) => x && x.inlineData && x.inlineData.data)
  if (!p) throw new Error('No audio data returned from TTS model')
  return wav.decodeModelAudio(p.inlineData.data, p.inlineData.mimeType)
}

async function ttsCall(ctx, text, speechConfig) {
  const ai = ctx.getAI()
  let lastErr
  for (const model of TTS_MODELS) {
    try {
      const r = await ai.models.generateContent({
        model,
        contents: [{ parts: [{ text }] }],
        config: { responseModalities: [ctx.Modality.AUDIO], speechConfig },
      })
      return extractAudio(r)
    } catch (err) { lastErr = err; ctx.log.warn(`[ext] tts ${model} failed: ${String((err && err.message) || err).slice(0, 160)}`) }
  }
  throw lastErr || new Error('TTS failed')
}

const single = (voiceName) => ({ voiceConfig: { prebuiltVoiceConfig: { voiceName } } })

// delivery speed per difficulty level (level 3 and anything unknown keep the original wording)
const PACE = {
  1: 'Read this slowly and very clearly, with short natural pauses, for beginner English learners',
  2: 'Read this clearly at a steady, relaxed pace suitable for English learners',
  3: 'Read this clearly at a steady, natural pace suitable for English learners',
  4: 'Read this at a natural, brisk native-speaker pace, like a real IELTS recording',
}
async function renderChunk(ctx, chunk, voices, level) {
  const names = [...new Set(chunk.map((l) => l.speaker))]
  const pace = PACE[level] || PACE[3]
  if (names.length === 2) {
    try {
      const text = `${pace}. Two speakers:\n` + chunk.map((l) => `${l.speaker}: ${l.text}`).join('\n')
      return await ttsCall(ctx, text, {
        multiSpeakerVoiceConfig: { speakerVoiceConfigs: names.map((n) => ({ speaker: n, voiceConfig: { prebuiltVoiceConfig: { voiceName: voices[n] } } })) },
      })
    } catch (err) {
      ctx.log.warn('[ext] multi-speaker TTS failed, falling back to one voice per line')
    }
  }
  // one voice per line (consecutive lines of one speaker are merged to save calls)
  const groups = []
  for (const l of chunk) {
    const g = groups[groups.length - 1]
    if (g && g.speaker === l.speaker) g.text += ' ' + l.text
    else groups.push({ speaker: l.speaker, text: l.text })
  }
  const parts = []
  let rate = 24000
  for (const g of groups) {
    const a = await ttsCall(ctx, `${pace}: ${g.text}`, single(voices[g.speaker]))
    rate = a.sampleRate
    parts.push(a.samples, wav.silence(350, rate))
  }
  return { samples: wav.concat(parts), sampleRate: rate }
}

async function renderAudio(ctx, s) {
  const voices = assignVoices(s.speakers, s.context)
  const chunks = chunkLines(s.lines)
  const parts = []
  let rate = 24000
  for (const c of chunks) {
    const a = await renderChunk(ctx, c, voices, s.level)
    rate = a.sampleRate
    parts.push(wav.resample(a.samples, a.sampleRate, OUT_RATE), wav.silence(500, OUT_RATE))
  }
  const samples = wav.concat(parts)
  return { wavBuf: wav.toWav(samples, OUT_RATE), seconds: Math.round(samples.length / OUT_RATE) }
}

function audioHandler(ctx, audioLimiterCheck) {
  return async (req, res) => {
    try {
      sweep()
      const s = sessions.get(String(req.params.id || ''))
      if (!s || s.username !== req.username) throw httpError(404, 'This listening exercise has expired. Please generate a new one.', 'expired')
      if (s.bankFile) { // pre-built by the admin: the finished audio file is on disk
        const buf = await require('fs').promises.readFile(s.bankFile).catch(() => null)
        if (!buf) throw httpError(410, 'The audio is not available any more. Please start a new exercise.', 'expired')
        res.set({ 'Content-Type': 'audio/wav', 'Content-Length': String(buf.length), 'Cache-Control': 'private, no-store', 'X-Audio-Seconds': String(s.audioSeconds || 0) })
        return res.send(buf)
      }
      if (!s.audio) {
        if (!s.audioPromise) {
          const wait = audioLimiterCheck(req.username)
          if (wait) {
            res.set('Retry-After', String(wait))
            return res.status(429).json({ ok: false, code: 'rate_limited', retryAfter: wait, error: `Please wait ${wait} seconds before making more audio.` })
          }
          s.audioPromise = withSlot(() => renderAudio(ctx, s)).then((r) => {
            s.audio = r.wavBuf; s.audioAt = Date.now(); s.audioSeconds = r.seconds
          }).finally(() => { s.audioPromise = null })
        }
        await s.audioPromise
        sweep()
      }
      if (!s.audio) throw httpError(410, 'The audio expired. Please generate a new exercise.', 'expired')
      res.set({ 'Content-Type': 'audio/wav', 'Content-Length': String(s.audio.length), 'Cache-Control': 'private, no-store', 'X-Audio-Seconds': String(s.audioSeconds) })
      res.send(s.audio)
    } catch (err) { sendError(res, err, ctx.log) }
  }
}

// --------------------------------------------------------------- evaluation (deterministic, no extra AI call)
function evalHandler(ctx) {
  return async (req, res) => {
    try {
      const b = req.body || {}
      const s = sessions.get(String(b.id || ''))
      if (!s || s.username !== req.username) throw httpError(404, 'This listening exercise has expired. Please generate a new one.', 'expired')
      const answers = Array.isArray(b.answers) ? b.answers.slice(0, s.questions.length).map((n) => (Number.isInteger(n) ? n : -1)) : []
      let correct = 0
      const results = s.questions.map((q, i) => {
        const mine = answers[i] !== undefined ? answers[i] : -1
        const ok = mine === q.answerIndex
        if (ok) correct++
        return {
          index: i, correct: ok,
          yourAnswer: mine >= 0 && mine < q.options.length ? q.options[mine] : null,
          correctAnswer: q.options[q.answerIndex], correctIndex: q.answerIndex,
          explanation: q.explanation,
          evidence: q.evidenceLine !== null ? s.lines[q.evidenceLine].text : null,
          evidenceLine: q.evidenceLine,
        }
      })
      res.json({
        ok: true, correct, total: s.questions.length,
        percent: Math.round((correct / s.questions.length) * 100),
        results, transcript: s.lines, title: s.title, label: LABEL,
      })
    } catch (err) { sendError(res, err, ctx.log) }
  }
}

module.exports = { generateHandler, audioHandler, evalHandler, validateScript, assignVoices, chunkLines, sessions, sweep, LABEL, CONTEXTS, renderAudio, withSlot, IELTS_SECTIONS }
