'use strict'
const { cleanText, cleanLine, countWords, pick, shuffle, generateJson, sendError } = require('./util.cjs')

const TOPICS = [
  'daily life', 'education', 'technology', 'science', 'travel', 'history', 'environment', 'general knowledge',
]
const SUBTOPIC_HINTS = {
  'daily life': 'a habit, a routine, a hobby, a market, a neighbourhood, cooking, sleep',
  education: 'a learning method, a school system, a famous teacher, exams, libraries, online study',
  technology: 'an invention, how a device works, the internet, robots, cyber safety for beginners',
  science: 'an animal, the human body, space, weather, a simple experiment, a discovery',
  travel: 'a city, a famous route, a travel tip, a cultural custom, a national park',
  history: 'an ancient place, an inventor, a trade route, how something changed over time',
  environment: 'recycling, water, forests, renewable energy, a clean-city project',
  'general knowledge': 'sleep, music, colours, languages, sport, money, food around the world',
}

const schema = (Type) => ({
  type: Type.OBJECT,
  properties: {
    title: { type: Type.STRING },
    topic: { type: Type.STRING },
    passage: { type: Type.STRING },
    questions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          question: { type: Type.STRING },
          options: { type: Type.ARRAY, items: { type: Type.STRING } },
          answerIndex: { type: Type.INTEGER },
          explanation: { type: Type.STRING },
        },
        required: ['question', 'options', 'answerIndex', 'explanation'],
      },
    },
    glossary: {
      type: Type.ARRAY,
      items: { type: Type.OBJECT, properties: { word: { type: Type.STRING }, meaning: { type: Type.STRING } }, required: ['word', 'meaning'] },
    },
  },
  required: ['title', 'topic', 'passage', 'questions', 'glossary'],
})

function chooseTopic(recentTopics) {
  const recent = new Set(recentTopics.map((t) => t.toLowerCase()))
  const last = recentTopics.slice(0, 3).map((t) => t.toLowerCase())
  const fresh = TOPICS.filter((t) => !last.includes(t))
  const unseen = fresh.filter((t) => !recent.has(t))
  return pick(unseen.length ? unseen : fresh.length ? fresh : TOPICS)
}

function validate(o) {
  const title = cleanLine(o.title, 120)
  const passage = cleanText(o.passage, 4500)
  const words = countWords(passage)
  if (!title) throw new Error('missing title')
  if (words < 280) throw new Error('passage too short')
  if (words > 620) throw new Error('passage too long')

  const questions = []
  for (const q of Array.isArray(o.questions) ? o.questions : []) {
    const question = cleanLine(q && q.question, 260)
    const options = (Array.isArray(q && q.options) ? q.options : []).map((x) => cleanLine(x, 200)).filter(Boolean)
    const ai = Number(q && q.answerIndex)
    if (!question || options.length !== 4 || !Number.isInteger(ai) || ai < 0 || ai > 3) continue
    if (new Set(options.map((x) => x.toLowerCase())).size !== 4) continue
    // The model tends to put the right answer first or last. Shuffle and remap.
    const order = shuffle([0, 1, 2, 3])
    questions.push({
      question,
      options: order.map((i) => options[i]),
      answerIndex: order.indexOf(ai),
      explanation: cleanLine(q.explanation, 360),
    })
    if (questions.length >= 5) break
  }
  if (questions.length < 3) throw new Error('invalid questions (need at least 3 usable)')

  const glossary = (Array.isArray(o.glossary) ? o.glossary : [])
    .map((g) => ({ word: cleanLine(g && g.word, 40), meaning: cleanLine(g && g.meaning, 140) }))
    .filter((g) => g.word && g.meaning).slice(0, 14)

  return { title, topic: cleanLine(o.topic, 40), passage, wordCount: words, questions, glossary }
}

function handler(ctx) {
  return async (req, res) => {
    try {
      const b = req.body || {}
      const recentTitles = (Array.isArray(b.recentTitles) ? b.recentTitles : []).slice(0, 12).map((t) => cleanLine(t, 100)).filter(Boolean)
      const recentTopics = (Array.isArray(b.recentTopics) ? b.recentTopics : []).slice(0, 12).map((t) => cleanLine(t, 40)).filter(Boolean)
      const requested = cleanLine(b.topic, 40).toLowerCase()
      const topic = TOPICS.includes(requested) ? requested : chooseTopic(recentTopics)

      const prompt = `Write a reading practice passage for an English learner at IELTS band 5.5 to 6.5 level.
Topic area: ${topic}. Idea to draw from (choose something specific, not generic): ${SUBTOPIC_HINTS[topic]}.
${recentTitles.length ? `Do NOT reuse these recent titles or their subjects: ${recentTitles.map((t) => `"${t}"`).join('; ')}.` : ''}

Rules:
- passage: about 400 words (between 360 and 460), 3 or 4 short paragraphs separated by a blank line, clear factual or explanatory text, natural sentences of mixed length, no bullet points, no headings inside the passage.
- title: a short, interesting title. topic: the topic area in 1-2 words.
- questions: 4 multiple-choice questions (3 to 5 allowed) that test understanding of the passage only. Each has exactly 4 different options, answerIndex (0-3), and a one-sentence explanation that points to the part of the passage which proves the answer. Avoid "all of the above".
- glossary: 6 to 10 useful harder words from the passage with a short simple meaning.
Return JSON only.`

      const data = await generateJson(ctx, { task: 'question_generation', prompt, schema: schema(ctx.Type), temperature: 0.95, validate })
      res.json({ ok: true, id: `r-${Date.now().toString(36)}`, ...data, topic: data.topic || topic })
    } catch (err) { sendError(res, err, ctx.log) }
  }
}

module.exports = { handler, validate, chooseTopic, TOPICS }
