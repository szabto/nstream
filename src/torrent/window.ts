export interface WindowInput {
  positionSec: number
  durationSec: number
  /** Byte offset of the video file inside the torrent. */
  fileOffset: number
  fileLength: number
  pieceLength: number
  readAheadSec: number
  keepBehindSec: number
}

/** Inclusive absolute torrent piece ranges. `fetch` ⊆ `keep`. */
export interface WindowPieces {
  keepFrom: number
  keepTo: number
  fetchFrom: number
  fetchTo: number
}

/**
 * The rolling-buffer window around the playhead, mapping time → byte offset by the file's
 * average bitrate (fileLength / duration): keep [pos − keepBehind, pos + readAhead], fetch
 * [pos, pos + readAhead], clamped to the file. Without a usable duration only the file's first
 * piece is returned (the readers' own windows drive fetching until the duration is known).
 */
export function windowPieces(i: WindowInput): WindowPieces {
  const piece = (fileByte: number) => Math.floor((i.fileOffset + fileByte) / i.pieceLength)
  const lastByte = Math.max(0, i.fileLength - 1)
  if (!(i.durationSec > 0) || !Number.isFinite(i.durationSec)) {
    const p = piece(0)
    return { keepFrom: p, keepTo: p, fetchFrom: p, fetchTo: p }
  }
  const bps = i.fileLength / i.durationSec
  const clamp = (b: number) => Math.min(lastByte, Math.max(0, b))
  const pos = clamp(Math.max(0, i.positionSec) * bps)
  const behind = clamp(pos - Math.max(0, i.keepBehindSec) * bps)
  const ahead = clamp(pos + Math.max(0, i.readAheadSec) * bps)
  return { keepFrom: piece(behind), keepTo: piece(ahead), fetchFrom: piece(pos), fetchTo: piece(ahead) }
}
