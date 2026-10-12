import type { NcoreResult, ParsedRelease, Release, Resolution } from './types.ts'

type Rule = [RegExp, string]

const SOURCE_RULES: Rule[] = [
  [/\bremux\b/i, 'REMUX'],
  [/web-?dl/i, 'WEB-DL'],
  [/web-?rip/i, 'WEBRip'],
  [/\bweb\b/i, 'WEB'],
  [/bd-?rip/i, 'BDRip'],
  [/br-?rip/i, 'BRRip'],
  [/blu-?ray|\bbd(25|50|66|100)\b/i, 'BluRay'],
  [/hdtv/i, 'HDTV'],
  [/dvd-?rip/i, 'DVDRip'],
  [/\b(tc|telecine)\b/i, 'TC'],
  [/\b(cam|hdcam)\b/i, 'CAM'],
]

const CODEC_RULES: Rule[] = [
  [/x265|hevc|h\.?265/i, 'HEVC'],
  [/x264|h\.?264|\bavc\b/i, 'H.264'],
  [/vc-?1\b/i, 'VC-1'],
  [/\bav1\b/i, 'AV1'],
  [/xvid/i, 'XviD'],
]

const AUDIO_RULES: Rule[] = [
  [/truehd/i, 'TrueHD'],
  [/atmos/i, 'Atmos'],
  [/dts-?hd|dts-?x\b/i, 'DTS-HD'],
  [/dts(?!-?(hd|x\b))/i, 'DTS'],
  [/ddp|dd\+|e-?ac-?3/i, 'DD+'],
  [/\bdd(?=\d|\b)|\bac-?3\b/i, 'DD'],
  [/\baac/i, 'AAC'],
]

const FLAG_RULES: Rule[] = [
  [/\brepack\b/i, 'REPACK'],
  [/\bproper\b/i, 'PROPER'],
  [/remaster/i, 'REMASTERED'],
  [/\bextras?\b/i, 'EXTRAS'],
  [/\b3d\b/i, '3D'],
  [/open\.?matte/i, 'Open Matte'],
  [/\bimax\b/i, 'IMAX'],
  [/\bextended\b/i, 'EXTENDED'],
  [/directors?'?\.?cut/i, "Director's Cut"],
]

const FOREIGN = /\b(german|french|spanish|italian|russian|polish|czech|turkish)\b/i
const DISC = /\b(bd(25|50|66|100)|dvd[59]|complete\.?blu-?ray|iso)\b/i

function first(name: string, rules: Rule[]): string | null {
  for (const [re, label] of rules) if (re.test(name)) return label
  return null
}

function all(name: string, rules: Rule[]): string[] {
  return rules.filter(([re]) => re.test(name)).map(([, label]) => label)
}

function resolutionOf(name: string): Resolution {
  if (/2160p/i.test(name)) return '2160p'
  if (/1080[pi]/i.test(name)) return '1080p'
  if (/720p/i.test(name)) return '720p'
  if (/\b(uhd|4k)\b/i.test(name)) return '2160p'
  return 'SD'
}

export function parseReleaseName(name: string, currentYear: number = new Date().getFullYear()): ParsedRelease {
  const hdr: string[] = []
  if (/\b(dv|dovi)\b|dolby\.?vision/i.test(name)) hdr.push('DV')
  if (/hdr10(\+|plus)/i.test(name)) hdr.push('HDR10+')
  else if (/\bhdr(10)?\b/i.test(name)) hdr.push('HDR')

  const audio = all(name, AUDIO_RULES)
  const channels = name.match(/(?<!\d)([12578])\.([01])(?!\d)/)
  if (channels) audio.push(`${channels[1]}.${channels[2]}`)

  const foreign = name.match(FOREIGN)
  const group = name.trim().match(/-([A-Za-z0-9]+)$/)
  const years = [...name.matchAll(/(?:^|[.\s(_])((?:19|20)\d{2})(?=$|[.\s)_])/g)]
    .map((m) => Number(m[1]))
    .filter((y) => y <= currentYear + 1)

  return {
    resolution: resolutionOf(name),
    source: first(name, SOURCE_RULES),
    videoCodec: first(name, CODEC_RULES),
    hdr,
    audio,
    flags: all(name, FLAG_RULES),
    foreignLanguage: foreign ? foreign[1][0].toUpperCase() + foreign[1].slice(1).toLowerCase() : null,
    group: group ? group[1] : null,
    year: years.length ? years[years.length - 1] : null,
    discImage: DISC.test(name),
  }
}

export function toRelease(r: NcoreResult): Release {
  const parsed = parseReleaseName(r.release_name)
  if (r.category.startsWith('dvd')) parsed.discImage = true
  return {
    torrentId: String(r.torrent_id),
    name: r.release_name,
    category: r.category,
    lang: r.category.endsWith('_hun') ? 'hu' : 'en',
    sizeBytes: Number(r.size) || 0,
    seeders: Number(r.seeders) || 0,
    leechers: Number(r.leechers) || 0,
    freeleech: Boolean(r.freeleech),
    imdbId: r.imdb_id ? r.imdb_id : null,
    parsed,
  }
}
