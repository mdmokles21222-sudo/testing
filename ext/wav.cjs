'use strict'
// Tiny PCM / WAV helpers (mono, 16-bit). No dependencies.

/**
 * Turn what the TTS model returned (base64) into raw mono 16-bit samples.
 * The API may return a WAV file (RIFF header) or headerless PCM (mime like "audio/L16;codec=pcm;rate=24000").
 * Returns { samples: Int16Array, sampleRate }.
 */
function decodeModelAudio(b64, mimeType) {
  const buf = Buffer.from(String(b64 || ''), 'base64')
  if (buf.length < 4) throw new Error('empty audio')
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.length > 44) {
    let pos = 12
    let rate = 24000, channels = 1, bits = 16
    while (pos + 8 <= buf.length) {
      const id = buf.toString('ascii', pos, pos + 4)
      let size = buf.readUInt32LE(pos + 4)
      const body = pos + 8
      if (id === 'fmt ') {
        channels = buf.readUInt16LE(body + 2)
        rate = buf.readUInt32LE(body + 4)
        bits = buf.readUInt16LE(body + 14)
      } else if (id === 'data') {
        if (bits !== 16) throw new Error(`unsupported WAV bit depth ${bits}`)
        if (body + size > buf.length || size === 0xFFFFFFFF) size = buf.length - body // streamed WAV with unknown size
        return { samples: toMono(pcm16(buf.subarray(body, body + size)), channels), sampleRate: rate }
      }
      pos = body + size + (size % 2)
    }
    throw new Error('WAV has no data chunk')
  }
  const m = /rate=(\d{4,6})/i.exec(mimeType || '')
  return { samples: pcm16(buf), sampleRate: m ? Number(m[1]) : 24000 }
}

function pcm16(buf) {
  const n = Math.floor(buf.length / 2)
  const out = new Int16Array(n)
  for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(i * 2)
  return out
}

function toMono(samples, channels) {
  if (channels <= 1) return samples
  const n = Math.floor(samples.length / channels)
  const out = new Int16Array(n)
  for (let i = 0; i < n; i++) {
    let s = 0
    for (let c = 0; c < channels; c++) s += samples[i * channels + c]
    out[i] = Math.round(s / channels)
  }
  return out
}

function silence(ms, rate) { return new Int16Array(Math.round((ms / 1000) * rate)) }

function concat(parts) {
  let n = 0
  for (const p of parts) n += p.length
  const out = new Int16Array(n)
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}

/** Linear resample (fine for speech). */
function resample(samples, from, to) {
  if (from === to) return samples
  const n = Math.max(1, Math.round((samples.length * to) / from))
  const out = new Int16Array(n)
  const ratio = from / to
  for (let i = 0; i < n; i++) {
    const pos = i * ratio
    const i0 = Math.floor(pos)
    const i1 = Math.min(samples.length - 1, i0 + 1)
    const f = pos - i0
    out[i] = Math.round((samples[i0] || 0) * (1 - f) + (samples[i1] || 0) * f)
  }
  return out
}

function toWav(samples, rate) {
  const data = Buffer.alloc(samples.length * 2)
  for (let i = 0; i < samples.length; i++) data.writeInt16LE(samples[i], i * 2)
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8)
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34)
  h.write('data', 36); h.writeUInt32LE(data.length, 40)
  return Buffer.concat([h, data])
}

module.exports = { decodeModelAudio, silence, concat, resample, toWav }
