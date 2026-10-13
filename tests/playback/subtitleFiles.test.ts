import { it, expect } from 'vitest'
import { subtitlesForFile } from '../../src/playback/subtitleFiles.ts'

const f = (path: string) => ({ name: path.split('/').pop()!, path })

it('a movie keeps all its subtitles', () => {
  const files = [f('M/movie.mkv'), f('M/movie.hun.srt'), f('M/Subs/eng.srt')]
  expect(subtitlesForFile(files, [1, 2], 0)).toEqual([1, 2])
})

it('a pack offers only the played episode\'s subtitles', () => {
  const files = [
    f('Show.S01/Show.S01E01.mkv'), f('Show.S01/Show.S01E02.mkv'),
    f('Show.S01/Show.S01E01.hun.srt'), f('Show.S01/Show.S01E02.hun.srt'), f('Show.S01/Subs/show.s01.e02.eng.srt'),
    f('Show.S01/Show.S01E01.mkv.srt'),
  ]
  expect(subtitlesForFile(files, [2, 3, 4, 5], 1)).toEqual([3, 4])
  expect(subtitlesForFile(files, [2, 3, 4, 5], 0)).toEqual([2, 5])
})

it('a folder per episode: subtitles in the video\'s own folder belong to it', () => {
  const files = [f('S/E1/video.mkv'), f('S/E1/hun.srt'), f('S/E2/video.mkv'), f('S/E2/hun.srt')]
  expect(subtitlesForFile(files, [1, 3], 2)).toEqual([3])
})
