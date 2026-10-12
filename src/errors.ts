export class NcoreAuthError extends Error {
  constructor(message = 'nCore login failed') {
    super(message)
    this.name = 'NcoreAuthError'
  }
}

export class TmdbAuthError extends Error {
  constructor(message = 'TMDB API key rejected') {
    super(message)
    this.name = 'TmdbAuthError'
  }
}

export class NotConfiguredError extends Error {
  constructor(message = 'App is not configured') {
    super(message)
    this.name = 'NotConfiguredError'
  }
}

export class TranscodeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TranscodeError'
  }
}

export class NotFoundError extends Error {
  constructor(message = 'Not found') {
    super(message)
    this.name = 'NotFoundError'
  }
}

/** Starting one more transcode would exceed `maxTranscodes` (HTTP 429 `transcode_limit`). */
export class TranscodeLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TranscodeLimitError'
  }
}

/** A background download would not fit in the cache (HTTP 507 `cache_full`). */
export class CacheFullError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CacheFullError'
  }
}
