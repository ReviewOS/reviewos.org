/**
 * A page of diff rows costs what its size says it should.
 *
 * stx 0.2.1087 looked for the page's next expression again from every tag, so
 * the cost grew with the square of the page: one file of a megabyte held the
 * page process for five seconds, and a lockfile update is that big. A crawler
 * walking those pages took the whole site down for most of a day.
 *
 * Four megabytes, because that separates the two by far more than a slow runner
 * can: well under a second when the cost is linear, most of a minute when not.
 */
import { expect, test } from 'bun:test'
import { processDirectives } from '@stacksjs/stx/process'
import { parseDiff } from '../../app/Actions/Pull/diff'
import { renderDiffFile } from '../../app/Actions/Pull/rows'

test('four megabytes of diff rows before an expression renders promptly', async () => {
  const lines = Array.from({ length: 2500 }, (unused, index) => `+    "package-${index}": ["package-${index}@1.0.${index}", "", {}, "sha512-${index}"],`)
  const file = parseDiff(`diff --git a/bun.lock b/bun.lock\n--- a/bun.lock\n+++ b/bun.lock\n@@ -0,0 +1,2500 @@\n${lines.join('\n')}\n`)[0]!
  const row = renderDiffFile(file)
  const html = row.repeat(Math.ceil(4_000_000 / row.length))

  await processDirectives('<p>{{ value }}</p>', { value: 1 }, '/tmp/reviewos-large-warm.stx', {}, new Set())
  const started = performance.now()
  const page = await processDirectives('<article>{!! html !!}</article><footer>{{ value }}</footer>', { html, value: 7 }, '/tmp/reviewos-large-page.stx', {}, new Set())

  expect(page).toContain('<footer>7</footer>')
  expect(performance.now() - started).toBeLessThan(8000)
}, 120_000)
