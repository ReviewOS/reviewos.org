import { expect, test } from 'bun:test'
import { idlePollDelay } from '../../app/Actions/Runner/localExecutor'

test('recently busy runners stay responsive and long idle runners limit requests', () => {
  expect(idlePollDelay(0)).toBe(5000)
  expect(idlePollDelay(59_999)).toBe(5000)
  expect(idlePollDelay(60_000)).toBe(15_000)
  let claims = 0
  for (let elapsed = 0; elapsed < 86_400_000; elapsed += idlePollDelay(elapsed))
    claims++
  expect(claims).toBe(5768)
})

test('explicit intervals and the autoscaler shutdown deadline take precedence', () => {
  expect(idlePollDelay(120_000, 250)).toBe(250)
  expect(idlePollDelay(120_000, 30_000)).toBe(30_000)
  expect(idlePollDelay(119_000, undefined, 120_000)).toBe(1000)
  expect(idlePollDelay(119_000, 2000, 120_000)).toBe(1000)
})
