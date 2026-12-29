'use strict'
// Encryption of API keys at rest (AES-256-GCM).
//
// Secret: AI_SECRET (an environment variable, best practice on a host such as Northflank: set it as a secret).
// If it is not set, a random 32-byte secret is created once and kept in data/ai-secret.key (mode 0600).
// Be honest about what that gives you: with the environment variable, someone who only gets a copy of the data
// folder (backup, ZIP, repository) cannot read the keys. With the key file, the secret sits next to the encrypted
// keys, so it only protects against casual exposure (for example a pasted file or a log), not against anyone who
// can read the whole data folder.

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data')

function secretKey() {
  if (secretKey.cached) return secretKey.cached
  let material = process.env.AI_SECRET
  let source = 'env'
  if (!material) {
    const file = process.env.AI_SECRET_FILE || path.join(DATA_DIR, 'ai-secret.key')
    source = 'file'
    try { material = fs.readFileSync(file, 'utf8').trim() } catch { material = '' }
    if (!material) {
      material = crypto.randomBytes(32).toString('hex')
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, material, { mode: 0o600 })
    }
  }
  secretKey.cached = { key: crypto.createHash('sha256').update(String(material)).digest(), source }
  return secretKey.cached
}

function encrypt(plain) {
  const { key } = secretKey()
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()])
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join(':')
}

/** Returns the original text, or null if the value is damaged or was encrypted with a different secret. */
function decrypt(blob) {
  try {
    const [v, iv, tag, ct] = String(blob).split(':')
    if (v !== 'v1') return null
    const d = crypto.createDecipheriv('aes-256-gcm', secretKey().key, Buffer.from(iv, 'base64'))
    d.setAuthTag(Buffer.from(tag, 'base64'))
    return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8')
  } catch { return null }
}

const secretSource = () => secretKey().source
module.exports = { encrypt, decrypt, secretSource }
