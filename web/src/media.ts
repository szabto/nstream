interface MediaRef {
  id: number
  kind?: 'movie' | 'show'
  availability?: { available: boolean; checkedAt?: number } | null
}

export const isShow = (m: MediaRef): boolean => m.kind === 'show'
export const cardHref = (m: MediaRef): string => (isShow(m) ? `/show/${m.id}` : `/movie/${m.id}`)
/** TMDB movie and TV ids overlap: list keys need the kind. */
export const cardKey = (m: MediaRef): string => `${isShow(m) ? 'show' : 'movie'}-${m.id}`

/** "Only available" filter. Series have no availability until episode playback exists: keep them. */
export function passesAvailability(m: MediaRef, onlyAvailable: boolean): boolean {
  return !onlyAvailable || isShow(m) || Boolean(m.availability?.available)
}
