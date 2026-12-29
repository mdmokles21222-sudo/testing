'use strict'
// Small JSON file with debounced, atomic writes. Nothing is lost on a normal stop: the pending write is flushed
// synchronously when the process exits or receives SIGTERM (what hosts such as Northflank send on redeploy).
const fs = require('fs')
const path = require('path')

const all = new Set()
let hooked = false
function hook() {
  if (hooked) return
  hooked = true
  process.on('exit', () => { for (const s of all) s.flush() })
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.once(sig, () => { for (const s of all) s.flush(); process.kill(process.pid, sig) })
  }
}

class JsonStore {
  constructor(file, fallback, { mode = 0o600, delay = 400 } = {}) {
    this.file = file; this.mode = mode; this.delay = delay; this.timer = null; this.dirty = false
    try { this.data = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { this.data = null }
    if (!this.data || typeof this.data !== 'object') this.data = typeof fallback === 'function' ? fallback() : fallback
    all.add(this); hook()
  }
  touch() {
    this.dirty = true
    if (this.timer) return
    this.timer = setTimeout(() => { this.timer = null; this.flush() }, this.delay)
    if (this.timer.unref) this.timer.unref()
  }
  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    if (!this.dirty) return
    this.dirty = false
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const tmp = this.file + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: this.mode })
      fs.renameSync(tmp, this.file)
    } catch (e) { console.error('[ai] could not save', path.basename(this.file), e && e.message) }
  }
  close() { this.flush(); all.delete(this) }
}
module.exports = { JsonStore }
