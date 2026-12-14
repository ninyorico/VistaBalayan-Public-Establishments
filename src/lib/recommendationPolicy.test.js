import test from 'node:test'
import assert from 'node:assert/strict'
import { matchesRecommendationConstraints, supportsReportingService } from './recommendationPolicy.js'

const category = (type) => type === 'hotel' ? 'Hotel' : 'Resort'

test('service policy treats visitor, accommodation, both, and unknown metadata explicitly', () => {
  assert.equal(supportsReportingService('visitor', 'visitor'), true)
  assert.equal(supportsReportingService('visitor', 'accommodation'), false)
  assert.equal(supportsReportingService('accommodation', 'accommodation'), true)
  assert.equal(supportsReportingService('accommodation', 'visitor'), false)
  assert.equal(supportsReportingService('both', 'visitor'), true)
  assert.equal(supportsReportingService('both', 'accommodation'), true)
  assert.equal(supportsReportingService(null, 'accommodation'), false)
})

test('recommendation constraints require every explicit filter', () => {
  const hotel = { type: 'hotel', reporting_mode: 'visitor' }
  assert.equal(matchesRecommendationConstraints(hotel, 'Hotel', 'visitor', category), true)
  assert.equal(matchesRecommendationConstraints(hotel, 'Resort', 'visitor', category), false)
  assert.equal(matchesRecommendationConstraints(hotel, 'Hotel', 'accommodation', category), false)
  assert.equal(matchesRecommendationConstraints({ type: 'resort', reporting_mode: 'both' }, 'Resort', 'accommodation', category), true)
})
