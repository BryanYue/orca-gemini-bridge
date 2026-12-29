import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  getWebModelMenuKeywords,
  normalizeModel,
  normalizeThinkingLevel,
  parseModelMenuKeywords,
  resolveModelAndThinking,
} from '../src/core/model-tier.ts'

test('maps work types, semantic tiers, legacy aliases, and custom menu keywords', () => {
  assert.deepEqual(
    resolveModelAndThinking({ workType: 'extract', defaultModel: 'auto', defaultThinkingLevel: 'low' }),
    { model: 'fast', thinkingLevel: 'medium', workType: 'extract' },
  )
  assert.deepEqual(
    resolveModelAndThinking({ workType: 'implement', defaultModel: 'auto', defaultThinkingLevel: 'low' }),
    { model: 'fast', thinkingLevel: 'high', workType: 'implement' },
  )
  assert.deepEqual(
    resolveModelAndThinking({ workType: 'code', defaultModel: 'auto', defaultThinkingLevel: 'low' }),
    { model: 'pro', thinkingLevel: 'xhigh', workType: 'code' },
  )
  assert.deepEqual(
    resolveModelAndThinking({ workType: 'review', defaultModel: 'auto', defaultThinkingLevel: 'low' }),
    { model: 'pro', thinkingLevel: 'xhigh', workType: 'review' },
  )

  // Explicit overrides and legacy aliases
  assert.deepEqual(
    resolveModelAndThinking({
      workType: 'extract',
      model: 'Carbon',
      effort: 'xhigh',
      defaultModel: 'auto',
      defaultThinkingLevel: 'low',
    }),
    { model: 'thinking', thinkingLevel: 'xhigh', workType: 'extract' },
  )

  assert.equal(normalizeModel('2.5 Flash'), 'fast')
  assert.equal(normalizeModel('日常帮助 Helium'), 'fast')
  assert.equal(normalizeModel('Gemini Pro'), 'pro')
  assert.equal(normalizeModel('unknown', 'pro'), 'pro')
  assert.equal(normalizeThinkingLevel('fast'), 'low')
  assert.equal(normalizeThinkingLevel('high'), 'high')
  assert.equal(normalizeThinkingLevel('max'), 'xhigh')
  assert.equal(normalizeThinkingLevel('med'), 'medium')

  const custom = parseModelMenuKeywords('fast=2.5 Flash; neon=Gemini 2.5 Pro, invalid')
  assert.deepEqual(custom, { fast: '2.5 Flash', pro: 'Gemini 2.5 Pro' })
  assert.deepEqual(getWebModelMenuKeywords('fast', 'fast=2.5 Flash').slice(0, 2), ['2.5 Flash', 'Fast'])
  assert.deepEqual(getWebModelMenuKeywords('auto', 'fast=2.5 Flash'), [])
})
