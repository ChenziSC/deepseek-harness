import { describe, expect, it } from 'vitest'
import { analyzeBm25, analyzeEnglishV1, analyzeMixedZhEnV1, ENGLISH_ANALYZER, MIXED_ZH_EN_ANALYZER } from '../src/bm25.ts'
import { compareCodePoints } from '../src/ordering.ts'

describe('english-v1', () => {
  it('normalizes case, compatibility characters, letters, and numbers', () => {
    expect(analyzeEnglishV1('Vitamin Ｄ-3, TEST_42!')).toEqual(['vitamin', 'd', '3', 'test', '42'])
    expect(analyzeEnglishV1('---')).toEqual([])
  })

  it('compares Unicode code points and prefix lengths', () => {
    expect(compareCodePoints('a', 'b')).toBeLessThan(0)
    expect(compareCodePoints('a', 'aa')).toBeLessThan(0)
    expect(compareCodePoints('same', 'same')).toBe(0)
  })
})

describe('mixed-zh-en-v1', () => {
  it('encodes Latin words, numbers, underscores, Han unigrams, and Han bigrams', () => {
    expect(analyzeMixedZhEnV1('API＿v２ 中文 A.P.I.')).toEqual([
      'w_api_v2',
      'c1_4e2d',
      'c2_4e2d_6587',
      'c1_6587',
      'w_a',
      'w_p',
      'w_i',
    ])
  })

  it('uses punctuation as a boundary and emits ASCII-safe terms', () => {
    const terms = analyzeMixedZhEnV1('Café—检索，实验！')
    expect(terms).toEqual([
      'w_cafxe9_',
      'c1_68c0',
      'c2_68c0_7d22',
      'c1_7d22',
      'c1_5b9e',
      'c2_5b9e_9a8c',
      'c1_9a8c',
    ])
    expect(terms.every(term => /^[\x00-\x7F]+$/u.test(term))).toBe(true)
    expect(analyzeMixedZhEnV1('---')).toEqual([])
  })

  it('dispatches through analyzeBm25 according to the recorded analyzer revision', () => {
    expect(analyzeBm25(ENGLISH_ANALYZER, 'Hello World')).toEqual(['hello', 'world'])
    expect(analyzeBm25(MIXED_ZH_EN_ANALYZER, 'Hello 中文')).toEqual(['w_hello', 'c1_4e2d', 'c2_4e2d_6587', 'c1_6587'])
  })
})
