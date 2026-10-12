import { describe, it, expect } from 'vitest'
import { mergeCues, parseVtt, serializeVtt, srtToVtt } from '../../src/shared/vtt.ts'

const sample = `WEBVTT

00:01.000 --> 00:03.500
Hello

NOTE comment

01:00:02.250 --> 01:00:04.000 align:start
Line one
Line two
`

describe('vtt', () => {
  it('parses cues with short and long timestamps', () => {
    expect(parseVtt(sample)).toEqual([
      { start: 1, end: 3.5, text: 'Hello' },
      { start: 3602.25, end: 3604, text: 'Line one\nLine two' },
    ])
  })

  it('round-trips through serializeVtt', () => {
    expect(parseVtt(serializeVtt(parseVtt(sample)))).toEqual(parseVtt(sample))
    expect(serializeVtt([{ start: 3602.25, end: 3604, text: 'x' }])).toBe('WEBVTT\n\n01:00:02.250 --> 01:00:04.000\nx\n')
  })

  it('merges, dedupes and sorts cue lists', () => {
    const a = [{ start: 5, end: 6, text: 'b' }, { start: 1, end: 2, text: 'a' }]
    const b = [{ start: 1, end: 2, text: 'a' }, { start: 9, end: 10, text: 'c' }]
    expect(mergeCues([a, b]).map((c) => c.text)).toEqual(['a', 'b', 'c'])
  })

  it('handles CRLF input and empty files', () => {
    expect(parseVtt('WEBVTT\r\n\r\n00:00.500 --> 00:01.000\r\nx\r\n')).toEqual([{ start: 0.5, end: 1, text: 'x' }])
    expect(parseVtt('')).toEqual([])
  })
})

describe('srtToVtt', () => {
  it('converts SRT numbering and comma timestamps', () => {
    const srt = '1\r\n00:00:01,000 --> 00:00:02,500\r\nSzia\r\n\r\n2\r\n00:01:00,000 --> 00:01:01,000\r\n<i>Hello</i>\r\n'
    expect(srtToVtt(srt)).toBe('WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nSzia\n\n00:01:00.000 --> 00:01:01.000\n<i>Hello</i>\n')
  })
})
