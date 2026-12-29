'use strict'
// Vocabulary lookup: type a Bangla OR English word, get the English word, Bangla meaning, a simple definition,
// English synonyms and English examples.
// NO AI is used and no AI request is spent: translation is Google Translate (through the connected Google Sheet's
// Apps Script, exactly as the original lookup did) and the definition, synonyms and examples come from the free
// dictionaryapi.dev service. Results are cached for 24 hours.

const { cleanLine, sendError, httpError } = require('./util.cjs')

const cache = new Map() // key -> { at, value }
const MAX_CACHE = 1500, TTL = 1000 * 60 * 60 * 24
const isBangla = (s) => /[ঀ-৿]/.test(s)
const DICT = () => (process.env.DICTIONARY_BASE_URL || 'https://api.dictionaryapi.dev/api/v2/entries/en').replace(/\/+$/, '')

async function dictionary(word) {
  const w = String(word || '').trim().toLowerCase()
  if (!w || w.split(/\s+/).length > 3) return null // the dictionary only knows words and very short phrases
  try {
    const res = await fetch(`${DICT()}/${encodeURIComponent(w)}`, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) return null
    const arr = await res.json()
    const e = Array.isArray(arr) ? arr[0] : null
    if (!e) return null
    const meanings = Array.isArray(e.meanings) ? e.meanings : []
    const first = meanings[0] || {}
    const defs = meanings.flatMap((m) => (m.definitions || []).map((d) => ({ pos: m.partOfSpeech, def: d.definition, ex: d.example })))
    const synonyms = [...new Set(meanings.flatMap((m) => [...(m.synonyms || []), ...(m.definitions || []).flatMap((d) => d.synonyms || [])]))]
    return {
      phonetic: e.phonetic || (e.phonetics || []).map((p) => p.text).find(Boolean) || '',
      audio: (e.phonetics || []).map((p) => p.audio).filter((u) => typeof u === 'string' && /^https:\/\/.+\.(mp3|ogg|wav)$/i.test(u)).sort((a, b) => (/-uk\./.test(b) ? 1 : 0) - (/-uk\./.test(a) ? 1 : 0))[0] || '',
      partOfSpeech: first.partOfSpeech || '',
      meaning: (defs[0] && defs[0].def) || '',
      synonyms,
      examples: defs.map((d) => d.ex).filter(Boolean),
    }
  } catch { return null }
}

function build(query, english, bangla, d, old) {
  const od = (old && old.dict) || {}
  const om = (od.meanings && od.meanings[0]) || {}
  const pick = (v, n) => cleanLine(v, n)
  const synonyms = [...new Set([...(d ? d.synonyms : []), ...(od.synonyms || [])].map((x) => pick(x, 40)).filter((x) => x && !isBangla(x)))].slice(0, 6)
  const examples = [...new Set((d ? d.examples : []).map((x) => pick(x, 220)).filter((x) => x.length > 8 && !isBangla(x)))].slice(0, 3).map((en) => ({ en }))
  return {
    ok: true, query, english: pick(english, 80), bangla: pick(bangla, 120),
    partOfSpeech: pick((d && d.partOfSpeech) || om.partOfSpeech, 24), phonetic: pick((d && d.phonetic) || od.phonetic, 40), audio: (d && d.audio) || '',
    meaning: pick((d && d.meaning) || (om.definitions && om.definitions[0]), 240), synonyms, examples, source: 'google',
  }
}

function handler(ctx) {
  return async (req, res) => {
    try {
      const word = cleanLine(req.body && req.body.word, 80)
      if (!word) throw httpError(400, 'Type a word first.')
      if (!/[\p{L}]/u.test(word)) throw httpError(400, 'Type a Bangla or English word.')
      const key = word.toLowerCase()
      const hit = cache.get(key)
      if (hit && Date.now() - hit.at < TTL) return res.json(hit.value)
      const bn = isBangla(word)
      let old = null
      try { old = ctx.lookup ? await ctx.lookup(word) : null } catch { old = null } // Google Translate via the Sheet's Apps Script
      let english = bn ? cleanLine(old && old.english, 80) : word
      let bangla = bn ? word : cleanLine(old && old.bangla, 120)
      if (bn && (!english || english === word || isBangla(english))) throw httpError(503, 'Bangla search needs the Google Translate connection, which is not available right now. Try again in a moment, or type the English word.')
      if (!bn && bangla === word) bangla = '' // translation unavailable: do not repeat the English word as its own meaning
      const d = await dictionary(english)
      const value = build(word, english, bangla, d, old)
      if (!value.meaning && !value.bangla && !value.synonyms.length) throw httpError(404, 'No result for this word. Check the spelling and try again.')
      if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value)
      cache.set(key, { at: Date.now(), value })
      res.json(value)
    } catch (err) { sendError(res, err, ctx.log) }
  }
}
module.exports = { handler }
