interface MediaRef {
  id: number
  kind?: 'movie' | 'show'
  availability?: { available: boolean; checkedAt?: number } | null
}

export const isShow = (m: MediaRef): boolean => m.kind === 'show'
export const cardHref = (m: MediaRef): string => (isShow(m) ? `/show/${m.id}` : `/movie/${m.id}`)
/** TMDB movie and TV ids overlap: list keys need the kind. */
export const cardKey = (m: MediaRef): string => `${isShow(m) ? 'show' : 'movie'}-${m.id}`

/** `kind:id` — the key of the server's availability map. */
export const availabilityKey = (m: MediaRef): string => `${isShow(m) ? 'show' : 'movie'}:${m.id}`

/** "Only available" filter: only titles confirmed to have a seeded nCore release (movies and series). */
export function passesAvailability(m: MediaRef, onlyAvailable: boolean, known?: { available: boolean }): boolean {
  return !onlyAvailable || Boolean((known ?? m.availability)?.available)
}
