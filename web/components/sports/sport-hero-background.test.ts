import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CURATED_SPORTS } from 'common/sports-schedule'
import { SportHeroBackground } from './sport-hero-background'

const artwork = (sport: string) =>
  renderToStaticMarkup(
    createElement(SportHeroBackground, {
      game: { sport },
      left: { answerId: 'a', color: null },
      right: { answerId: 'b', color: null },
    })
  )

test('each curated sport has artwork beyond the unknown sport fallback', () => {
  const fallback = artwork('unknown-sport')
  for (const { key } of CURATED_SPORTS)
    assert.notEqual(artwork(key), fallback, key)
  assert.notEqual(artwork('esports'), fallback)
})

test('leagues share the artwork of their sport and switching sports changes it', () => {
  assert.equal(artwork('nba'), artwork('wncaab'))
  assert.equal(artwork('nfl'), artwork('ncaaf'))
  assert.equal(artwork('nhl'), artwork('hockey'))
  const sports = ['nba', 'soccer', 'nfl', 'nhl', 'mlb', 'tennis']
  assert.equal(new Set(sports.map(artwork)).size, sports.length)
})
