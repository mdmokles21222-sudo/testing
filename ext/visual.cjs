'use strict'
// Structured visuals for IELTS Writing Task 1. The topic request already asks the AI for the numbers behind the chart
// (same single request, no image generation, no extra call). This file checks that data, and builds the written
// description FROM it, so the picture and the text can never disagree. The browser draws the chart from the data.
// If the data is not usable the topic is simply served as text only (the old behaviour).

const { cleanLine } = require('./util.cjs')

const KINDS = ['bar', 'line', 'pie', 'table', 'mixed', 'process', 'map']
/** Task 1 types offered to the AI, and the visual kind each one needs. */
const TASK1_TYPES = [
  ['line graph', 'line'], ['bar chart', 'bar'], ['table', 'table'], ['pie chart comparison', 'pie'],
  ['mixed chart (bars and a line on one axis)', 'mixed'], ['process (steps)', 'process'], ['map change (two dates)', 'map'],
]

const visualSchema = (Type) => ({
  type: Type.OBJECT,
  description: 'The exact data behind the visual, drawn by the app.',
  properties: {
    kind: { type: Type.STRING, description: 'bar, line, pie, table, mixed, process or map' },
    title: { type: Type.STRING },
    unit: { type: Type.STRING, description: 'for example "%", "thousand tonnes", "US$ million"' },
    labels: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'x-axis categories or years; table column headings; pie slices; process steps in order; for map exactly two dates' },
    series: { type: Type.ARRAY, items: { type: Type.OBJECT, properties: { name: { type: Type.STRING }, values: { type: Type.ARRAY, items: { type: Type.NUMBER } }, style: { type: Type.STRING, description: 'mixed charts only: bar or line' } }, required: ['name', 'values'] } },
    places: { type: Type.ARRAY, items: { type: Type.OBJECT, properties: { name: { type: Type.STRING }, row: { type: Type.INTEGER }, col: { type: Type.INTEGER }, before: { type: Type.BOOLEAN }, after: { type: Type.BOOLEAN } }, required: ['name', 'row', 'col', 'before', 'after'] }, description: 'maps only: features on a 5 x 5 grid (row and col 0 to 4), present in the first and/or second date' },
  },
  required: ['kind'],
})

/** Instructions for the AI, specific to each kind. */
const KIND_HELP = {
    bar: 'visual.kind "bar": 3 to 6 labels (categories or years), 1 to 3 series, one number per label per series, realistic values, one unit.',
    line: 'visual.kind "line": 5 to 8 labels (usually years or months), 1 to 3 series, one number per label per series, one unit.',
    pie: 'visual.kind "pie": 3 to 6 labels (slices), exactly ONE series; if the unit is "%" the values must add up to 100.',
    table: 'visual.kind "table": labels are the column headings (2 to 5), series are the rows (3 to 6, name = row label), one number per column per row.',
    mixed: 'visual.kind "mixed": 4 to 7 labels, at least one series with style "bar" and one with style "line" (the line may use the same unit), one number per label per series.',
    process: 'visual.kind "process": labels are 4 to 8 short steps in order (2 to 6 words each); no series.',
    map: 'visual.kind "map": labels are exactly two dates (for example "1995" and "2020"); places are 4 to 9 features of a small area on a 5 x 5 grid (row and col 0 to 4, no two features of the same date in one cell); each feature is present before, after, or both.',
}
function promptFor(kind) {
  return `Also return \`visual\`: the exact data the app will draw. Keep dataDescription consistent with it. ${KIND_HELP[kind]} Write the instruction line (title) so it names this kind of visual correctly.`
}

const finite = (n) => typeof n === 'number' && Number.isFinite(n)
const round3 = (n) => Math.round(n * 1000) / 1000
const uniq = (a) => new Set(a.map((x) => x.toLowerCase())).size === a.length

/** Returns a clean visual object or null. Never throws. */
function normalize(raw, wantKind) {
  try {
    if (!raw || typeof raw !== 'object') return null
    const kind = String(raw.kind || '').toLowerCase().trim()
    if (!KINDS.includes(kind) || (wantKind && kind !== wantKind)) return null
    const v = { kind, title: cleanLine(raw.title, 140), unit: cleanLine(raw.unit, 30), labels: [], series: [], places: [] }
    const labels = (Array.isArray(raw.labels) ? raw.labels : []).map((l) => cleanLine(l, 28)).filter(Boolean)
    v.labels = labels
    if (kind === 'process') return labels.length >= 3 && labels.length <= 9 ? { ...v, labels } : null
    if (kind === 'map') {
      if (labels.length !== 2 || labels[0] === labels[1]) return null
      const places = (Array.isArray(raw.places) ? raw.places : []).map((p) => ({ name: cleanLine(p && p.name, 30), row: Number(p && p.row), col: Number(p && p.col), before: !!(p && p.before), after: !!(p && p.after) }))
      if (places.length < 3 || places.length > 12 || places.some((p) => !p.name || !Number.isInteger(p.row) || !Number.isInteger(p.col) || p.row < 0 || p.row > 4 || p.col < 0 || p.col > 4 || (!p.before && !p.after))) return null
      if (!uniq(places.map((p) => p.name))) return null
      for (const t of ['before', 'after']) { const cells = places.filter((p) => p[t]).map((p) => `${p.row},${p.col}`); if (new Set(cells).size !== cells.length) return null }
      if (!places.some((p) => p.before !== p.after)) return null // a "change" map must show at least one change
      return { ...v, places }
    }
    const series = (Array.isArray(raw.series) ? raw.series : []).map((s) => ({ name: cleanLine(s && s.name, 30), values: Array.isArray(s && s.values) ? s.values.map((x) => (finite(x) ? round3(x) : NaN)) : [], style: String((s && s.style) || '').toLowerCase() === 'line' ? 'line' : 'bar' }))
    const minL = kind === 'line' ? 4 : kind === 'table' ? 2 : kind === 'pie' ? 3 : 3
    if (labels.length < minL || labels.length > 10 || !uniq(labels)) return null
    if (!series.length || series.length > (kind === 'table' ? 8 : 5) || series.some((s) => !s.name || s.values.length !== labels.length || s.values.some((x) => !finite(x) || x < 0 || x > 1e9))) return null
    if (!uniq(series.map((s) => s.name))) return null
    if (kind === 'pie') {
      if (series.length !== 1) return null
      const sum = series[0].values.reduce((a, b) => a + b, 0)
      if (!(sum > 0)) return null
      if (/%/.test(v.unit)) { if (Math.abs(sum - 100) > 4) return null; series[0].values = series[0].values.map((x) => round3((x * 100) / sum)) }
    }
    if (kind === 'mixed' && !(series.some((s) => s.style === 'line') && series.some((s) => s.style === 'bar'))) return null
    return { ...v, series }
  } catch { return null }
}

const list = (a) => (a.length > 1 ? `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}` : a[0] || '')
const num = (n, unit) => `${n}${/^%/.test(unit) ? '%' : ''}`

/** The written version of the data, built from the same numbers the chart is drawn from. */
function describe(v) {
  const u = v.unit && !/^%/.test(v.unit) ? ` (${v.unit})` : ''
  const head = v.title ? `${v.title.replace(/[.\s]+$/, '')}.` : ''
  if (v.kind === 'process') return `${head} The process has ${v.labels.length} stages, in this order: ${v.labels.map((l, i) => `${i + 1}) ${l}`).join('; ')}.`.trim()
  if (v.kind === 'map') {
    const [a, b] = v.labels, at = (t) => v.places.filter((p) => p[t]).map((p) => p.name)
    const only = (x, y) => v.places.filter((p) => p[x] && !p[y]).map((p) => p.name)
    const parts = [`${head} Two maps show the same area in ${a} and in ${b}.`, `In ${a} the area has: ${list(at('before'))}.`, `In ${b} it has: ${list(at('after'))}.`]
    if (only('after', 'before').length) parts.push(`New in ${b}: ${list(only('after', 'before'))}.`)
    if (only('before', 'after').length) parts.push(`Removed by ${b}: ${list(only('before', 'after'))}.`)
    const same = v.places.filter((p) => p.before && p.after).map((p) => p.name)
    if (same.length) parts.push(`Unchanged: ${list(same)}.`)
    return parts.join(' ').trim()
  }
  const unitLine = v.unit ? ` Figures are in ${v.unit}.` : ''
  if (v.kind === 'pie') return `${head}${unitLine} Shares: ${v.labels.map((l, i) => `${l} ${num(v.series[0].values[i], v.unit)}`).join(', ')}.`.trim()
  if (v.kind === 'table') return `${head}${unitLine} Columns: ${v.labels.join(', ')}. ${v.series.map((s) => `${s.name}: ${v.labels.map((l, i) => `${l} ${num(s.values[i], v.unit)}`).join(', ')}`).join('. ')}.`.trim()
  const what = v.kind === 'mixed' ? 'The chart combines bars and a line' : v.kind === 'bar' ? 'The bar chart compares' : 'The line graph tracks'
  return `${head} ${what}${u}.${unitLine} ${v.series.map((s) => `${s.name}${v.kind === 'mixed' ? ` (${s.style})` : ''}: ${v.labels.map((l, i) => `${l} ${num(s.values[i], v.unit)}`).join(', ')}`).join('. ')}.`.replace(/\s+/g, ' ').trim()
}

module.exports = { KINDS, KIND_HELP, TASK1_TYPES, visualSchema, promptFor, normalize, describe }
