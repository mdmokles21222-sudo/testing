'use strict'
// Schema helpers shared by every provider.
//  - The app describes structured output once, with Gemini's `Type` enums.
//  - toJsonSchema() turns that into standard JSON Schema for OpenAI-compatible providers.
//  - validateAgainst() checks the answer locally, because only some providers enforce a schema
//    (and even those can return a near-miss), so a non-Gemini answer is never trusted unchecked.

const TYPE_MAP = { OBJECT: 'object', ARRAY: 'array', STRING: 'string', INTEGER: 'integer', NUMBER: 'number', BOOLEAN: 'boolean' }

/**
 * @param {object} s  schema written with Gemini's Type enums
 * @param {{strict?: boolean}} opt  strict = every property required + additionalProperties:false (what constrained decoding needs)
 */
function toJsonSchema(s, opt = {}) {
  if (!s || typeof s !== 'object') return s
  const out = {}
  const t = TYPE_MAP[String(s.type || '').toUpperCase()] || (typeof s.type === 'string' ? s.type.toLowerCase() : undefined)
  if (t) out.type = t
  if (s.description) out.description = s.description
  if (Array.isArray(s.enum)) out.enum = s.enum.slice()
  if (typeof s.minimum === 'number') out.minimum = s.minimum
  if (typeof s.maximum === 'number') out.maximum = s.maximum
  if (typeof s.minItems !== 'undefined' && !opt.strict) out.minItems = Number(s.minItems)
  if (typeof s.maxItems !== 'undefined' && !opt.strict) out.maxItems = Number(s.maxItems)
  if (t === 'array' && s.items) out.items = toJsonSchema(s.items, opt)
  if (t === 'object') {
    const props = s.properties || {}
    out.properties = {}
    const required = Array.isArray(s.required) ? s.required : []
    for (const k of Object.keys(props)) {
      let p = toJsonSchema(props[k], opt)
      // strict mode needs every key listed as required; an optional key becomes nullable instead
      if (opt.strict && !required.includes(k) && typeof p.type === 'string') p = { ...p, type: [p.type, 'null'] }
      out.properties[k] = p
    }
    out.required = opt.strict ? Object.keys(props) : required.filter((k) => k in props)
    if (opt.strict) out.additionalProperties = false
  }
  if (s.nullable && typeof out.type === 'string') out.type = [out.type, 'null']
  return out
}

/** Minimal validator for the subset above. Returns null when fine, otherwise a short error. */
function validateAgainst(js, v, path = '$') {
  if (!js || typeof js !== 'object') return null
  const types = Array.isArray(js.type) ? js.type : js.type ? [js.type] : null
  if (v === null && types && types.includes('null')) return null
  if (types) {
    const ok = types.some((t) => {
      if (t === 'object') return v && typeof v === 'object' && !Array.isArray(v)
      if (t === 'array') return Array.isArray(v)
      if (t === 'string') return typeof v === 'string'
      if (t === 'integer') return Number.isInteger(v)
      if (t === 'number') return typeof v === 'number' && Number.isFinite(v)
      if (t === 'boolean') return typeof v === 'boolean'
      if (t === 'null') return v === null
      return true
    })
    if (!ok) return `${path}: wrong type`
  }
  if (Array.isArray(js.enum) && !js.enum.includes(v)) return `${path}: not an allowed value`
  if (typeof v === 'number') {
    if (typeof js.minimum === 'number' && v < js.minimum) return `${path}: below minimum`
    if (typeof js.maximum === 'number' && v > js.maximum) return `${path}: above maximum`
  }
  if (Array.isArray(v)) {
    if (js.minItems != null && v.length < js.minItems) return `${path}: too few items`
    if (js.maxItems != null && v.length > js.maxItems) return `${path}: too many items`
    if (js.items) for (let i = 0; i < v.length; i++) { const e = validateAgainst(js.items, v[i], `${path}[${i}]`); if (e) return e }
  }
  if (v && typeof v === 'object' && !Array.isArray(v) && js.properties) {
    for (const k of js.required || []) if (!(k in v) || v[k] === undefined) return `${path}.${k}: missing`
    for (const k of Object.keys(js.properties)) if (k in v) { const e = validateAgainst(js.properties[k], v[k], `${path}.${k}`); if (e) return e }
  }
  return null
}

module.exports = { toJsonSchema, validateAgainst }
