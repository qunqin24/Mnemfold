// Offsets count Unicode code points, including line breaks. Even a single
// unbroken line can be retrieved in full without splitting a surrogate pair.
export function pageText(text: string, bytes: number, offset = 0, limit = Infinity) {
  let index = 0
  let start = 0
  let end = 0
  for (const ch of text) {
    if (index < offset) {
      start += ch.length
      end = start
    } else {
      bytes -= Buffer.byteLength(ch)
      if (bytes < 0 || index - offset >= limit) break
      end += ch.length
    }
    index++
  }
  return { text: text.slice(start, end), next: end < text.length ? index : undefined }
}

export function clip(text: string, bytes: number) {
  return Buffer.byteLength(text) <= bytes ? text : pageText(text, bytes - 3).text + "…"
}
