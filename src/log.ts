export function redact(text: string): string {
  return text.replace(/key=[A-Za-z0-9]+/g, 'key=***')
}

/** An error (or anything thrown) as log text, with secrets redacted. */
export function errText(err: unknown): string {
  return redact(String(err))
}
