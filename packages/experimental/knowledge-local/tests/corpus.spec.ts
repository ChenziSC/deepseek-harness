import { describe, expect, it } from 'vitest'
import { CorpusFormatError, parseCorpusDocumentLine, parseCorpusJsonl } from '../src/corpus.ts'

describe('generic corpus JSONL', () => {
  it('validates and sorts documents independently of line order', () => {
    const documents = parseCorpusJsonl([
      '{"id":"doc-b","text":"Beta"}',
      '',
      '{"id":"doc-a","title":"Alpha","text":"Body","source":"fixture"}',
      '',
    ].join('\n'))

    expect(documents).toEqual([
      { id: 'doc-a', title: 'Alpha', text: 'Body', source: 'fixture' },
      { id: 'doc-b', text: 'Beta' },
    ])
  })

  it('reports duplicate ids and unknown fields with a line number', () => {
    expect(() => parseCorpusJsonl('{"id":"a","text":"one"}\n{"id":"a","text":"two"}'))
      .toThrow(new CorpusFormatError('corpus.jsonl', 2, 'duplicate document id "a"'))
    expect(() => parseCorpusJsonl('{"id":"a","text":"one","extra":true}'))
      .toThrow('corpus.jsonl:1: unknown field "extra"')
  })

  it('normalizes source version, validity, and replacement metadata', () => {
    expect(parseCorpusJsonl(JSON.stringify({
      id: 'policy-v2',
      title: 'Policy',
      source: 'handbook',
      sourceVersion: '2026.02',
      validFrom: '2026-02-01T08:00:00+08:00',
      validUntil: '2026-06-01T00:00:00Z',
      supersedes: 'policy-v1',
      text: 'Current policy.',
    }))).toEqual([{
      id: 'policy-v2',
      title: 'Policy',
      source: 'handbook',
      sourceVersion: '2026.02',
      validFrom: '2026-02-01T00:00:00.000Z',
      validFromMs: Date.parse('2026-02-01T00:00:00.000Z'),
      validUntil: '2026-06-01T00:00:00.000Z',
      validUntilMs: Date.parse('2026-06-01T00:00:00.000Z'),
      supersedes: 'policy-v1',
      text: 'Current policy.',
    }])
  })

  it.each([
    [{ sourceVersion: '   ' }, 'sourceVersion must be a non-empty string'],
    [{ sourceVersion: 1 }, 'sourceVersion must be a string'],
    [{ validFrom: '2026-02-01' }, 'validFrom must be an RFC 3339 timestamp with an explicit timezone'],
    [{ validUntil: '2026-02-30T00:00:00Z' }, 'validUntil must be a valid RFC 3339 timestamp'],
    [{ validFrom: '2026-02-01T00:00:00Z', validUntil: '2026-02-01T00:00:00Z' }, 'validFrom must be earlier than validUntil'],
    [{ supersedes: 1 }, 'supersedes must be a string'],
    [{ supersedes: 'doc' }, 'supersedes must differ from id'],
  ])('rejects invalid version metadata %j', (metadata, message) => {
    expect(() => parseCorpusJsonl(JSON.stringify({ id: 'doc', text: 'body', ...metadata }), 'fixture.jsonl'))
      .toThrow(`fixture.jsonl:1: ${message}`)
  })

  it.each([
    ['{', 'invalid JSON'],
    ['null', 'expected a JSON object'],
    ['[]', 'expected a JSON object'],
    ['1', 'expected a JSON object'],
    ['{"id":"","text":"body"}', 'id must be a non-empty string'],
    ['{"id":"a","text":1}', 'text must be a non-empty string'],
    ['{"id":"a","text":"body","title":1}', 'title must be a string'],
    ['{"id":"a","text":"body","source":1}', 'source must be a string'],
  ])('rejects malformed generic corpus input %j', (input, message) => {
    expect(() => parseCorpusDocumentLine(input, 'fixture.jsonl', 1)).toThrow(`fixture.jsonl:1: ${message}`)
  })
})
