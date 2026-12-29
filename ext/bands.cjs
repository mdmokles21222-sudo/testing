'use strict'
// Raw score -> band tables and the overall band rule for the Mock Test.
//
// Sources: Listening table = the table published on ielts.com.au (39-40 = 9 ... 11-12 = 4); Academic Reading
// anchors (15 -> 5, 23 -> 6, 30 -> 7, 35 -> 8) = IDP's Reading page. The in-between Reading steps and the values
// below the lowest published Listening row are the commonly published averages. Real tests shift each cut-off by
// about one mark from test to test, so everything built from this table is an ESTIMATE (and our AI-written
// papers are not calibrated to real exam difficulty). Academic module only.

const roundHalf = (n) => Math.round(n * 2) / 2

// [minimum correct answers, band], highest first
const LISTENING = [[39, 9], [37, 8.5], [35, 8], [32, 7.5], [30, 7], [26, 6.5], [23, 6], [18, 5.5], [16, 5], [13, 4.5], [11, 4], [8, 3.5], [6, 3], [4, 2.5], [2, 2], [1, 1], [0, 0]]
const READING_ACADEMIC = [[39, 9], [37, 8.5], [35, 8], [33, 7.5], [30, 7], [27, 6.5], [23, 6], [19, 5.5], [15, 5], [13, 4.5], [10, 4], [8, 3.5], [6, 3], [4, 2.5], [2, 2], [1, 1], [0, 0]]

function lookup(table, raw) {
  const r = Math.max(0, Math.floor(Number(raw) || 0))
  for (const [min, band] of table) if (r >= min) return band
  return 0
}

/** Scores out of `total` questions are scaled to 40 first, so a mock with fewer than 40 questions still gets a band. */
function scale40(correct, total) {
  if (!total) return 0
  return Math.round((correct / total) * 40)
}
const listeningBand = (correct, total = 40) => lookup(LISTENING, scale40(correct, total))
const readingBand = (correct, total = 40) => lookup(READING_ACADEMIC, scale40(correct, total))

/** Writing: Task 2 counts double. */
const writingBand = (t1, t2) => roundHalf((Number(t1) + 2 * Number(t2)) / 3)

/** Overall = mean of the four, rounded to the nearest half band (x.25 -> x.5, x.75 -> next whole band). */
function overallBand({ L, R, W, S }) {
  const v = [L, R, W, S]
  if (v.some((x) => typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 9)) return null
  return roundHalf((L + R + W + S) / 4)
}

module.exports = { listeningBand, readingBand, writingBand, overallBand, roundHalf, LISTENING, READING_ACADEMIC, scale40 }
