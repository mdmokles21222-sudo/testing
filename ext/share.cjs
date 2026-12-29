// Share links for mock results: base64 data plus a signature, so nobody can edit the score inside a link.
const fs = require('fs'), path = require('path'), crypto = require('crypto')
const bands = require('./bands.cjs')
const DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data')
function key() {
  const f = path.join(DIR, 'share.key')
  try { return fs.readFileSync(f, 'utf8') } catch { fs.mkdirSync(DIR, { recursive: true }); const k = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(f, k, { mode: 0o600 }); return k }
}
const sign = (body) => crypto.createHmac('sha256', key()).update(body).digest('base64url').slice(0, 22)

function register({ app, requireAuth }) {
  app.post('/api/share', requireAuth, (req, res) => {
    const b = (Array.isArray(req.body.bands) ? req.body.bands : []).map(Number)
    if (b.length !== 4 || !b.every((n) => n >= 0 && n <= 9 && (n * 2) % 1 === 0)) return res.status(400).json({ ok: false, error: 'Invalid result.' })
    const body = Buffer.from(JSON.stringify({ u: req.username, b, d: String(req.body.title || '').slice(0, 60) })).toString('base64url')
    res.json({ ok: true, token: `${body}.${sign(body)}` })
  })
  app.get('/api/share/:token', (req, res) => {
    const [body, sig] = String(req.params.token).split('.')
    const good = body && sig && sig.length === 22 && Buffer.byteLength(sig) === 22 && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(sign(body)))
    if (!good) return res.status(404).json({ ok: false, error: 'This share link is not valid.' })
    const p = JSON.parse(Buffer.from(body, 'base64url').toString())
    res.json({ ok: true, user: p.u, title: p.d, bands: p.b, overall: bands.overallBand({ L: p.b[0], R: p.b[1], W: p.b[2], S: p.b[3] }) })
  })
}
module.exports = { register }
