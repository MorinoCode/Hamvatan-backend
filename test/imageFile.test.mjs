import assert from 'node:assert/strict'
import test from 'node:test'
import { detectImage, IMAGE_CONTENT_TYPES } from '../src/lib/imageFile.js'

// ابعاد/نوع تصویر فقط از بایت‌ها خوانده می‌شود؛ هر فرمت و هر شاخه‌ی خراب
// باید null بدهد، نه استثنا یا نوع حدسی.

function png(width = 12, height = 8) {
  const buffer = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0)
  buffer.write('IHDR', 12, 'ascii')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return buffer
}

function jpeg(width = 32, height = 16) {
  const buffer = Buffer.alloc(20)
  buffer.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08], 0)
  buffer.writeUInt16BE(height, 7)
  buffer.writeUInt16BE(width, 9)
  return buffer
}

function webpVp8(width = 320, height = 240) {
  const buffer = Buffer.alloc(30)
  buffer.write('RIFF', 0, 'ascii')
  buffer.write('WEBP', 8, 'ascii')
  buffer.write('VP8 ', 12, 'ascii')
  buffer.writeUInt16LE(width, 26)
  buffer.writeUInt16LE(height, 28)
  return buffer
}

function webpVp8l(width = 200, height = 100) {
  const buffer = Buffer.alloc(30)
  buffer.write('RIFF', 0, 'ascii')
  buffer.write('WEBP', 8, 'ascii')
  buffer.write('VP8L', 12, 'ascii')
  buffer[20] = 0x2f
  buffer.writeUInt32LE(((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14), 21)
  return buffer
}

function webpVp8x(width = 640, height = 480) {
  const buffer = Buffer.alloc(30)
  buffer.write('RIFF', 0, 'ascii')
  buffer.write('WEBP', 8, 'ascii')
  buffer.write('VP8X', 12, 'ascii')
  buffer.writeUIntLE(width - 1, 24, 3)
  buffer.writeUIntLE(height - 1, 27, 3)
  return buffer
}

test('valid PNG, JPEG and all three WebP variants report dimensions', () => {
  assert.deepEqual(detectImage(png(1200, 630)), {
    mime: 'image/png',
    ext: 'png',
    width: 1200,
    height: 630,
  })
  assert.deepEqual(detectImage(jpeg(800, 450)), {
    mime: 'image/jpeg',
    ext: 'jpg',
    width: 800,
    height: 450,
  })
  assert.deepEqual(detectImage(webpVp8()), { mime: 'image/webp', ext: 'webp', width: 320, height: 240 })
  assert.deepEqual(detectImage(webpVp8l()), { mime: 'image/webp', ext: 'webp', width: 200, height: 100 })
  assert.deepEqual(detectImage(webpVp8x()), { mime: 'image/webp', ext: 'webp', width: 640, height: 480 })
  assert.deepEqual(IMAGE_CONTENT_TYPES, {
    png: 'image/png',
    jpg: 'image/jpeg',
    webp: 'image/webp',
    avif: 'image/avif',
  })
})

test('empty, non-buffer and truncated inputs are rejected', () => {
  assert.equal(detectImage(null), null)
  assert.equal(detectImage('not-a-buffer'), null)
  assert.equal(detectImage(Buffer.alloc(0)), null)
  assert.equal(detectImage(Buffer.alloc(10)), null)
  assert.equal(detectImage(png().subarray(0, 20)), null)
})

test('PNG with a wrong signature or wrong first chunk is rejected', () => {
  const badSignature = png()
  badSignature[0] = 0
  assert.equal(detectImage(badSignature), null)

  const badChunk = png()
  badChunk.write('XXXX', 12, 'ascii')
  assert.equal(detectImage(badChunk), null)
})

test('JPEG malformed markers, lengths and zero dimensions are rejected', () => {
  assert.equal(detectImage(Buffer.from([0xff, 0xd8])), null)
  assert.equal(detectImage(Buffer.from([0x00, 0xd8, 0x00, 0x00])), null)

  const noMarker = jpeg()
  noMarker[2] = 0x00
  assert.equal(detectImage(noMarker), null)

  const terminate = jpeg()
  terminate[3] = 0xd9
  assert.equal(detectImage(terminate), null)

  const scan = jpeg()
  scan[3] = 0xda
  assert.equal(detectImage(scan), null)

  const shortSegment = jpeg()
  shortSegment.writeUInt16BE(1, 4)
  assert.equal(detectImage(shortSegment), null)

  const truncatedSof = jpeg()
  truncatedSof.writeUInt16BE(0x0011, 4)
  assert.equal(detectImage(truncatedSof.subarray(0, 10)), null)

  assert.equal(detectImage(jpeg(0, 10)), null)
  assert.equal(detectImage(jpeg(10, 0)), null)
})

test('JPEG filler bytes and length-less markers are skipped safely', () => {
  const withFillers = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xd0, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x20]),
  ])
  assert.deepEqual(detectImage(withFillers), {
    mime: 'image/jpeg',
    ext: 'jpg',
    width: 32,
    height: 16,
  })

  const noSof = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00])
  assert.equal(detectImage(noSof), null)
})

test('WebP chunks outside the supported set and invalid payloads are rejected', () => {
  assert.equal(detectImage(Buffer.from('RIFFxxxxWEBP', 'ascii')), null)

  const wrongContainer = webpVp8()
  wrongContainer.write('XXXX', 0, 'ascii')
  assert.equal(detectImage(wrongContainer), null)

  const wrongWebp = webpVp8()
  wrongWebp.write('XXXX', 8, 'ascii')
  assert.equal(detectImage(wrongWebp), null)

  const unknownChunk = webpVp8()
  unknownChunk.write('VP8Z', 12, 'ascii')
  assert.equal(detectImage(unknownChunk), null)

  const zeroVp8 = webpVp8(0, 0)
  assert.equal(detectImage(zeroVp8), null)

  const badLossless = webpVp8l()
  badLossless[20] = 0
  assert.equal(detectImage(badLossless), null)
})
