'use strict'
// Import a mock test from a plain-text file (or JSON). The admin writes or pastes their own papers; whatever is not
// in the file can still be filled in by the AI with the Build button. Listening audio is made from the script.

const { cleanText, cleanLine, countWords } = require('./util.cjs')

const MAX_CHARS = 400000
const LETTERS = 'ABCD'

const TEMPLATE = `# Mock test import template. Lines that start with # are ignored.
# You may import only some parts. Missing parts can be made by the AI with the Build button.
# Repeat the LISTENING block up to 4 times and the READING block up to 3 times (numbers 1 to 4 and 1 to 3).
# Each question needs 2 to 4 options (A, B, C, D), one ANSWER letter, and a short WHY (optional).

TITLE: My IELTS Mock 1

=== LISTENING 1 ===
TITLE: Booking a library tour
SPEAKERS: Anna (female), Ben (male)
SCRIPT:
Anna: Good morning, city library. How can I help you?
Ben: Hello, I would like to book a tour of the library for my class, please.
Anna: Of course. How many students will there be?
Ben: Twenty-two, and two teachers. Is Thursday the fifteenth possible?
Anna: Thursday is fully booked, but we have space on Friday the sixteenth at ten thirty.
Ben: Friday is fine. Please book it for ten thirty.
QUESTIONS:
1. Which day does the caller finally book?
A. Thursday
B. Friday
C. Saturday
ANSWER: B
WHY: Thursday is full, so he agrees to Friday.
2. What time is the tour?
A. 9:30
B. 10:00
C. 10:30
ANSWER: C
WHY: Anna offers ten thirty and Ben accepts.

=== READING 1 ===
TITLE: The history of tea
PASSAGE:
Tea was first grown in China more than two thousand years ago. At first it was used as a medicine, and only later did people begin to drink it for pleasure.

Over the centuries the habit spread along trade routes to Japan, India and finally Europe, where it quickly became a fashionable drink among wealthy families.
QUESTIONS:
1. Why was tea first used?
A. As a medicine
B. As a decoration
C. As a gift
ANSWER: A
WHY: The passage says it was used as a medicine at first.
2. Where did tea become fashionable last?
A. Japan
B. India
C. Europe
ANSWER: C
WHY: Europe is the last place named.

=== WRITING ===
TASK 1: The chart shows the percentage of people who used public transport in four cities in 2010 and 2020. Summarise the information by selecting and reporting the main features.
DATA: Four cities: City A fell from 40% to 30%, City B rose from 20% to 35%, City C stayed at 25%, City D rose from 10% to 18%.
TASK 2: Some people think that children should start school at a very early age. Others believe they should start later. Discuss both views and give your own opinion.

=== SPEAKING ===
PART 1 TOPIC: Hometown
- Where is your hometown?
- What do you like most about it?
- Has it changed much in recent years?
PART 1 TOPIC: Free time
- What do you usually do in your free time?
- Do you prefer to relax at home or go out?
- Who do you spend most of your free time with?
CUE: Describe a teacher who helped you learn something important.
POINT: who the teacher was
POINT: what you learned
POINT: how the teacher helped you
POINT: and explain why this teacher was important to you
PART 3:
- Why do people choose to become teachers?
- How has education changed in your country?
- Do you think online learning can replace classrooms?
- What makes a good teacher?
`

class ImportError extends Error {
  constructor(errors) { super('Import problems'); this.errors = errors }
}

const stripBullet = (s) => s.replace(/^\s*[-*•]\s*/, '').trim()

function parseQuestionBlock(lines, where, errs) {
  // lines: array of {n, t}. Format: "1. question" / "A. option" ... / "ANSWER: B" / "WHY: ..."
  const qs = []
  let cur = null
  const flush = () => {
    if (!cur) return
    const label = `${where} question ${qs.length + 1}`
    if (cur.options.length < 2 || cur.options.length > 4) errs.push(`${label} (line ${cur.line}): needs 2 to 4 options (A, B, C, D), found ${cur.options.length}.`)
    else if (cur.answer === null) errs.push(`${label} (line ${cur.line}): missing "ANSWER: A/B/C/D".`)
    else if (cur.answer >= cur.options.length) errs.push(`${label} (line ${cur.line}): ANSWER points to an option that does not exist.`)
    else qs.push({ question: cur.q, options: cur.options, answerIndex: cur.answer, explanation: cur.why })
    cur = null
  }
  for (const { n, t } of lines) {
    let m
    if ((m = /^(\d{1,2})\s*[.)]\s*(.+)$/.exec(t)) && !/^[A-D]\s*[.)]/i.test(t)) { flush(); cur = { q: cleanLine(m[2], 300), options: [], answer: null, why: '', line: n }; continue }
    if (!cur) { if (t) errs.push(`${where} (line ${n}): text before the first numbered question: "${t.slice(0, 40)}".`); continue }
    if ((m = /^([A-D])\s*[.)]\s*(.+)$/i.exec(t))) { if (m[1].toUpperCase() !== LETTERS[cur.options.length]) errs.push(`${where} question ${qs.length + 1} (line ${n}): options must go A, B, C, D in order.`); cur.options.push(cleanLine(m[2], 220)); continue }
    if ((m = /^ANSWER\s*:\s*([A-D])\b/i.exec(t))) { cur.answer = LETTERS.indexOf(m[1].toUpperCase()); continue }
    if ((m = /^(?:WHY|EXPLANATION)\s*:\s*(.*)$/i.exec(t))) { cur.why = cleanLine(m[1], 360); continue }
    if (t) cur.q = cleanLine(cur.q + ' ' + t, 300)
  }
  flush()
  return qs
}

function checkQuestions(qs, where, errs, max = 20) {
  if (!qs.length) errs.push(`${where}: no valid questions found.`)
  if (qs.length > max) errs.push(`${where}: too many questions (${qs.length}, maximum ${max}).`)
  qs.forEach((q, i) => {
    if (new Set(q.options.map((x) => x.toLowerCase())).size !== q.options.length) errs.push(`${where} question ${i + 1}: two options are identical.`)
  })
}

function parseSpeakers(str, where, errs) {
  const out = []
  for (const part of String(str || '').split(',')) {
    const m = /^\s*([A-Za-z][A-Za-z.'-]{0,18})\s*(?:\(\s*(female|male|f|m)\s*\))?\s*$/i.exec(part)
    if (!m) { if (part.trim()) errs.push(`${where}: could not read speaker "${part.trim()}". Write it like: Anna (female), Ben (male).`); continue }
    out.push({ name: m[1], gender: m[2] ? (/^f/i.test(m[2]) ? 'female' : 'male') : '' })
  }
  out.forEach((s, i) => { if (!s.gender) s.gender = i % 2 === 0 ? 'female' : 'male' })
  return out
}

function buildListening(n, f, errs) {
  const where = `LISTENING ${n}`
  const speakers = parseSpeakers(f.speakers, where, errs)
  if (speakers.length < 1 || speakers.length > 3) errs.push(`${where}: SPEAKERS must list 1 to 3 people, like: Anna (female), Ben (male).`)
  const names = new Set(speakers.map((s) => s.name))
  const lines = []
  for (const { n: ln, t } of f.script) {
    if (!t) continue
    const m = /^([A-Za-z][A-Za-z.'-]{0,18})\s*:\s*(.+)$/.exec(t)
    if (!m) { errs.push(`${where} script (line ${ln}): every line must start with a speaker name and a colon, like "Anna: Hello".`); continue }
    if (!names.has(m[1])) { errs.push(`${where} script (line ${ln}): speaker "${m[1]}" is not listed in SPEAKERS.`); continue }
    lines.push({ speaker: m[1], text: cleanText(m[2], 900) })
  }
  if (lines.length < 3) errs.push(`${where}: the SCRIPT needs at least 3 lines.`)
  const questions = parseQuestionBlock(f.questions, where, errs)
  checkQuestions(questions, where, errs)
  const context = speakers.length === 1 ? (n === 4 ? 'academic_lecture' : 'announcement') : (n === 3 ? 'university_discussion' : 'everyday_conversation')
  return { n, title: cleanLine(f.title, 100) || `Listening ${n}`, speakers, lines, questions, context, imported: true, seconds: 0 }
}

function buildReading(n, f, errs) {
  const where = `READING ${n}`
  const passage = cleanText(f.passage.map((x) => x.t).join('\n'), 9000)
  const words = countWords(passage)
  if (words < 50) errs.push(`${where}: the PASSAGE is too short (${words} words).`)
  const questions = parseQuestionBlock(f.questions, where, errs)
  checkQuestions(questions, where, errs)
  return { n, title: cleanLine(f.title, 120) || `Passage ${n}`, passage, wordCount: words, questions, imported: true }
}

/** Plain-text format -> { title, listening:{n:..}, reading:{n:..}, writing?, speaking? } */
function parseText(text, errs) {
  const out = { title: '', listening: {}, reading: {}, writing: null, speaking: null }
  const raw = String(text).replace(/\r\n?/g, '\n').split('\n')
  let sec = null, key = null, cur = null
  const secs = []
  raw.forEach((line, i) => {
    const n = i + 1, t = line.trim()
    if (t.startsWith('#')) return
    let m
    if ((m = /^===\s*(LISTENING|READING)\s+(\d)\s*===$/i.exec(t))) {
      const kind = m[1].toLowerCase(), num = Number(m[2])
      if ((kind === 'listening' && (num < 1 || num > 4)) || (kind === 'reading' && (num < 1 || num > 3))) errs.push(`Line ${n}: ${kind.toUpperCase()} number must be ${kind === 'listening' ? '1 to 4' : '1 to 3'}.`)
      if (out[kind][num]) errs.push(`Line ${n}: ${kind.toUpperCase()} ${num} appears twice.`)
      cur = { kind, num, title: '', speakers: '', script: [], passage: [], questions: [], line: n }
      out[kind][num] = cur; sec = kind; key = null; secs.push(cur); return
    }
    if ((m = /^===\s*(WRITING|SPEAKING)\s*===$/i.exec(t))) {
      sec = m[1].toLowerCase(); key = null
      cur = sec === 'writing' ? { t1: '', data: '', t2: '', line: n } : { part1: [], cue: '', points: [], part3: [], line: n }
      if (out[sec]) errs.push(`Line ${n}: ${sec.toUpperCase()} appears twice.`)
      out[sec] = cur; return
    }
    if (!sec) { if ((m = /^TITLE\s*:\s*(.+)$/i.exec(t))) out.title = cleanLine(m[1], 80); else if (t) errs.push(`Line ${n}: text outside any section. Start a section with a line like "=== READING 1 ===".`); return }
    if (sec === 'listening' || sec === 'reading') {
      if ((m = /^TITLE\s*:\s*(.*)$/i.exec(t))) { cur.title = m[1]; key = null; return }
      if (sec === 'listening' && (m = /^SPEAKERS\s*:\s*(.*)$/i.exec(t))) { cur.speakers = m[1]; key = null; return }
      if (sec === 'listening' && /^SCRIPT\s*:\s*$/i.test(t)) { key = 'script'; return }
      if (sec === 'reading' && /^PASSAGE\s*:\s*$/i.test(t)) { key = 'passage'; return }
      if (/^QUESTIONS\s*:\s*$/i.test(t)) { key = 'questions'; return }
      if (key === 'script') cur.script.push({ n, t })
      else if (key === 'passage') cur.passage.push({ n, t: line.replace(/\s+$/, '') })
      else if (key === 'questions') cur.questions.push({ n, t })
      else if (t) errs.push(`Line ${n}: unexpected text in ${sec.toUpperCase()} ${cur.num}. Expected TITLE, ${sec === 'listening' ? 'SPEAKERS, SCRIPT' : 'PASSAGE'} or QUESTIONS.`)
      return
    }
    if (sec === 'writing') {
      if ((m = /^TASK\s*1\s*:\s*(.*)$/i.exec(t))) { cur.t1 = m[1]; key = 't1'; return }
      if ((m = /^DATA\s*:\s*(.*)$/i.exec(t))) { cur.data = m[1]; key = 'data'; return }
      if ((m = /^TASK\s*2\s*:\s*(.*)$/i.exec(t))) { cur.t2 = m[1]; key = 't2'; return }
      if (t && key) cur[key] += ' ' + t
      else if (t) errs.push(`Line ${n}: in WRITING use TASK 1:, DATA: and TASK 2:.`)
      return
    }
    if (sec === 'speaking') {
      if ((m = /^PART\s*1\s*TOPIC\s*:\s*(.+)$/i.exec(t))) { cur.part1.push({ topic: m[1], questions: [] }); key = 'p1'; return }
      if ((m = /^CUE\s*:\s*(.+)$/i.exec(t))) { cur.cue = m[1]; key = 'cue'; return }
      if ((m = /^POINT\s*:\s*(.+)$/i.exec(t))) { cur.points.push(m[1]); key = 'cue'; return }
      if (/^PART\s*3\s*:?\s*$/i.test(t)) { key = 'p3'; return }
      if (!t) return
      if (key === 'p1' && cur.part1.length) cur.part1[cur.part1.length - 1].questions.push(stripBullet(t))
      else if (key === 'p3') cur.part3.push(stripBullet(t))
      else errs.push(`Line ${n}: in SPEAKING use PART 1 TOPIC:, CUE:, POINT:, PART 3:.`)
    }
  })
  return out
}

function buildWriting(w, errs) {
  const t1 = cleanText(w.t1, 700), data = cleanText(w.data, 1200), t2 = cleanText(w.t2, 700)
  if (t1.length < 20) errs.push('WRITING: TASK 1 is missing or too short.')
  if (data.length < 20) errs.push('WRITING: DATA (a written description of the chart or table, since students see text, not a picture) is missing or too short.')
  if (t2.length < 20) errs.push('WRITING: TASK 2 is missing or too short.')
  return { task1: { title: t1, dataDescription: data, minWords: 150 }, task2: { title: t2, dataDescription: '', minWords: 250 } }
}

function buildSpeaking(s, errs) {
  const part1 = s.part1.map((p) => ({ topic: cleanLine(p.topic, 60), questions: p.questions.map((q) => cleanLine(q, 200)).filter(Boolean) }))
  if (!part1.length || part1.some((p) => p.questions.length < 2)) errs.push('SPEAKING: PART 1 needs at least one TOPIC with 2 or more questions (lines starting with -).')
  const prompt = cleanLine(s.cue, 220), points = s.points.map((x) => cleanLine(x, 140)).filter(Boolean)
  if (prompt.length < 10) errs.push('SPEAKING: CUE is missing (the Part 2 topic, for example "Describe a teacher...").')
  if (points.length < 3) errs.push('SPEAKING: the cue card needs at least 3 POINT: lines.')
  const part3 = s.part3.map((q) => cleanLine(q, 220)).filter(Boolean)
  if (part3.length < 3) errs.push('SPEAKING: PART 3 needs at least 3 questions (lines starting with -).')
  return { part1: part1.slice(0, 3), cue: { prompt, points: points.slice(0, 5) }, part3: part3.slice(0, 8) }
}

/** JSON import: same content, written as JSON. Converted to the text structure's output via the same builders. */
function fromJson(obj, errs) {
  const out = { title: cleanLine(obj.title, 80), listening: {}, reading: {}, writing: null, speaking: null }
  const qs = (arr, where) => (Array.isArray(arr) ? arr : []).map((q, i) => {
    const options = (Array.isArray(q && q.options) ? q.options : []).map((x) => cleanLine(x, 220))
    const ai = Number(q && q.answerIndex)
    if (!q || !cleanLine(q.question, 300) || options.length < 2 || options.length > 4 || !Number.isInteger(ai) || ai < 0 || ai >= options.length) { errs.push(`${where} question ${i + 1}: needs "question", 2-4 "options" and a valid "answerIndex" (0-based).`); return null }
    return { question: cleanLine(q.question, 300), options, answerIndex: ai, explanation: cleanLine(q.explanation, 360) }
  }).filter(Boolean)
  ;(Array.isArray(obj.listening) ? obj.listening : []).forEach((s, i) => {
    const n = Number(s && s.n) || i + 1, where = `listening ${n}`
    const speakers = (Array.isArray(s.speakers) ? s.speakers : []).map((x) => ({ name: cleanLine(x && x.name, 20), gender: /^f/i.test(String(x && x.gender)) ? 'female' : 'male' }))
    const names = new Set(speakers.map((x) => x.name))
    const lines = (Array.isArray(s.lines) ? s.lines : []).filter((l) => l && names.has(l.speaker) && cleanText(l.text, 900)).map((l) => ({ speaker: l.speaker, text: cleanText(l.text, 900) }))
    if (speakers.length < 1 || speakers.length > 3 || lines.length < 3) errs.push(`${where}: needs 1-3 speakers and at least 3 lines that use those speaker names.`)
    const questions = qs(s.questions, where); checkQuestions(questions, where, errs)
    out.listening[n] = { n, title: cleanLine(s.title, 100) || `Listening ${n}`, speakers, lines, questions, context: speakers.length === 1 ? (n === 4 ? 'academic_lecture' : 'announcement') : (n === 3 ? 'university_discussion' : 'everyday_conversation'), imported: true, seconds: 0, _done: true }
  })
  ;(Array.isArray(obj.reading) ? obj.reading : []).forEach((s, i) => {
    const n = Number(s && s.n) || i + 1, where = `reading ${n}`, passage = cleanText(s.passage, 9000)
    if (countWords(passage) < 50) errs.push(`${where}: passage too short.`)
    const questions = qs(s.questions, where); checkQuestions(questions, where, errs)
    out.reading[n] = { n, title: cleanLine(s.title, 120) || `Passage ${n}`, passage, wordCount: countWords(passage), questions, imported: true, _done: true }
  })
  if (obj.writing) out.writing = { _json: buildWriting({ t1: obj.writing.task1 && obj.writing.task1.title, data: obj.writing.task1 && obj.writing.task1.dataDescription, t2: obj.writing.task2 && obj.writing.task2.title }, errs) }
  if (obj.speaking) out.speaking = { _json: buildSpeaking({ part1: (obj.speaking.part1 || []).map((p) => ({ topic: p.topic, questions: p.questions || [] })), cue: obj.speaking.cue && obj.speaking.cue.prompt, points: (obj.speaking.cue && obj.speaking.cue.points) || [], part3: obj.speaking.part3 || [] }, errs) }
  return out
}

/** Returns { title, listening:[4 or undefined], reading:[3 or undefined], writing?, speaking? } or throws ImportError. */
function parseMockImport(input) {
  const text = String(input || '')
  if (!text.trim()) throw new ImportError(['The file is empty.'])
  if (text.length > MAX_CHARS) throw new ImportError([`The file is too large (limit ${MAX_CHARS} characters).`])
  const errs = []
  let raw
  if (/^\s*\{/.test(text)) {
    let obj
    try { obj = JSON.parse(text) } catch (e) { throw new ImportError([`This looks like JSON but it is not valid: ${String(e.message).slice(0, 120)}`]) }
    raw = fromJson(obj, errs)
  } else {
    raw = parseText(text, errs)
    for (const k of Object.keys(raw.listening)) raw.listening[k] = buildListening(Number(k), raw.listening[k], errs)
    for (const k of Object.keys(raw.reading)) raw.reading[k] = buildReading(Number(k), raw.reading[k], errs)
    if (raw.writing) raw.writing = { _json: buildWriting(raw.writing, errs) }
    if (raw.speaking) raw.speaking = { _json: buildSpeaking(raw.speaking, errs) }
  }
  const listening = [], reading = []
  for (const [k, v] of Object.entries(raw.listening)) { const { _done, ...rest } = v; listening[Number(k) - 1] = rest }
  for (const [k, v] of Object.entries(raw.reading)) { const { _done, ...rest } = v; reading[Number(k) - 1] = rest }
  const found = listening.filter(Boolean).length + reading.filter(Boolean).length + (raw.writing ? 1 : 0) + (raw.speaking ? 1 : 0)
  if (!found && !errs.length) errs.push('No sections found. Start each part with a line like "=== LISTENING 1 ===", "=== READING 1 ===", "=== WRITING ===" or "=== SPEAKING ===". Download the template to see the format.')
  if (errs.length) throw new ImportError(errs.slice(0, 20).concat(errs.length > 20 ? [`...and ${errs.length - 20} more problems.`] : []))
  return { title: raw.title, listening, reading, writing: raw.writing && raw.writing._json, speaking: raw.speaking && raw.speaking._json }
}

module.exports = { parseMockImport, ImportError, TEMPLATE }
