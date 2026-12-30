// FNV-1a 32-bit.
export function fnv(text) {
  let hash = 0x811c9dc5
  // The price keys are ASCII (a subset of UTF-8).
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193)
  return hash >>> 0
}
