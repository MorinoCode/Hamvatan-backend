// شناسایی نوع و ابعاد تصویر از خود بایت‌ها، بدون وابستگی بیرونی.
// به هدر Content-Type کلاینت اعتماد نمی‌کنیم؛ همین تابع مرجع نهایی است.

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

// مارکرهای SOF در JPEG؛ SOF0..SOF15 به‌جز DHT/JPG/DAC که SOF نیستند.
const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])

function pngSize(buffer) {
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  if (!width || !height) return null
  return { mime: 'image/png', ext: 'png', width, height }
}

function jpegSize(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null

  let offset = 2
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) return null
    let marker = buffer[offset + 1]
    // بایت‌های پرکننده 0xFF مجازند.
    while (marker === 0xff && offset + 2 < buffer.length) {
      offset += 1
      marker = buffer[offset + 1]
    }
    offset += 2

    // مارکرهای بدون طول.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (marker === 0xd9 || marker === 0xda) return null
    if (offset + 2 > buffer.length) return null

    const segmentLength = buffer.readUInt16BE(offset)
    if (segmentLength < 2) return null

    if (JPEG_SOF.has(marker)) {
      if (offset + 7 > buffer.length) return null
      const height = buffer.readUInt16BE(offset + 3)
      const width = buffer.readUInt16BE(offset + 5)
      if (!width || !height) return null
      return { mime: 'image/jpeg', ext: 'jpg', width, height }
    }

    offset += segmentLength
  }

  return null
}

function webpSize(buffer) {
  if (buffer.length < 30) return null
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') return null

  const chunk = buffer.toString('ascii', 12, 16)

  if (chunk === 'VP8 ') {
    // فریم هدر lossy: ابعاد ۱۴ بیتی در بایت‌های ۲۶..۲۹.
    const width = buffer.readUInt16LE(26) & 0x3fff
    const height = buffer.readUInt16LE(28) & 0x3fff
    return width && height ? { mime: 'image/webp', ext: 'webp', width, height } : null
  }

  if (chunk === 'VP8L') {
    if (buffer[20] !== 0x2f) return null
    const bits = buffer.readUInt32LE(21)
    return {
      mime: 'image/webp',
      ext: 'webp',
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
    }
  }

  if (chunk === 'VP8X') {
    // هر دو بعد +1 می‌شوند، پس هیچ‌وقت صفر نیستند.
    return {
      mime: 'image/webp',
      ext: 'webp',
      width: buffer.readUIntLE(24, 3) + 1,
      height: buffer.readUIntLE(27, 3) + 1,
    }
  }

  return null
}

/** @returns {{ mime: string, ext: string, width: number, height: number } | null} */
export function detectImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null
  return pngSize(buffer) ?? jpegSize(buffer) ?? webpSize(buffer)
}

export const IMAGE_CONTENT_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
}
