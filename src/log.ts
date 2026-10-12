export function redact(text: string): string {
  return text.replace(/key=[A-Za-z0-9]+/g, 'key=***')
}
