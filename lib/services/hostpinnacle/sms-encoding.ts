/**
 * HostPinnacle rejects a send with "Msg Text and MsgType Mismatch" when
 * msgType is "text" but the body contains characters outside GSM-7, or
 * msgType is "unicode" but the body is plain GSM-7.
 *
 * Word processors often insert curly quotes and long dashes. Those are
 * rewritten to GSM-7 equivalents so the message can send as text. Anything
 * that is still outside GSM-7 is sent as unicode.
 */

const GSM7_BASIC = new Set(
  [
    '@', '£', '$', '¥', 'è', 'é', 'ù', 'ì', 'ò', 'Ç', '\n', 'Ø', 'ø', '\r', 'Å', 'å',
    'Δ', '_', 'Φ', 'Γ', 'Λ', 'Ω', 'Π', 'Ψ', 'Σ', 'Θ', 'Ξ',
    'Æ', 'æ', 'ß', 'É', ' ', '!', '"', '#', '¤', '%', '&', "'", '(', ')', '*', '+', ',', '-', '.', '/',
    '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
    ':', ';', '<', '=', '>', '?', '¡',
    ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    'Ä', 'Ö', 'Ñ', 'Ü', '§', '¿',
    ...'abcdefghijklmnopqrstuvwxyz',
    'ä', 'ö', 'ñ', 'ü', 'à',
  ]
)

const GSM7_EXTENDED = new Set(['\f', '^', '{', '}', '\\', '[', '~', ']', '|', '€'])

const PUNCTUATION_TO_GSM: Record<string, string> = {
  '\u2018': "'",
  '\u2019': "'",
  '\u201A': "'",
  '\u201B': "'",
  '\u2032': "'",
  '\u201C': '"',
  '\u201D': '"',
  '\u201E': '"',
  '\u201F': '"',
  '\u2033': '"',
  '\u00AB': '"',
  '\u00BB': '"',
  '\u2039': "'",
  '\u203A': "'",
  '\u2010': '-',
  '\u2011': '-',
  '\u2012': '-',
  '\u2013': '-',
  '\u2014': '-',
  '\u2015': '-',
  '\u2212': '-',
  '\u2026': '...',
  '\u00A0': ' ',
  '\u202F': ' ',
  '\u2007': ' ',
  '\u2009': ' ',
  '\u200A': ' ',
  '\u2022': '*',
  '\u00B7': '.',
}

const INVISIBLE = /[\u200B-\u200D\u2060\uFEFF]/g

export function isGsm7(message: string): boolean {
  for (const char of message) {
    if (!GSM7_BASIC.has(char) && !GSM7_EXTENDED.has(char)) return false
  }
  return true
}

export function normalizeSmsPunctuation(message: string): string {
  const withoutInvisible = message.replace(INVISIBLE, '')
  let out = ''
  for (const char of withoutInvisible) {
    out += PUNCTUATION_TO_GSM[char] ?? char
  }
  return out
}

export function prepareSmsForSend(message: string): { msg: string; msgType: 'text' | 'unicode' } {
  const normalized = normalizeSmsPunctuation(message)
  if (isGsm7(normalized)) {
    return { msg: normalized, msgType: 'text' }
  }
  return { msg: message.replace(INVISIBLE, ''), msgType: 'unicode' }
}
