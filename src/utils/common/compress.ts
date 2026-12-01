import sharp, { type Metadata, type Sharp } from 'sharp'

import type { availableConvertFormat, IBuildInCompressOptions, IBuildInWaterMarkOptions, ILogger } from '../../types'
import { forceNumber, safeParse } from './config'
import { openOrientedImage } from './orientedImage'

/** Rejects absent or empty settings and nonpositive numbers before enabling processing operations. */
const validParam = (...params: any[]): boolean => {
  return params.every(param => {
    if (param === undefined || param === null) return false
    if (typeof param === 'string') return param !== ''
    if (typeof param === 'number') return param > 0
    if (typeof param === 'object') return Object.keys(param).length > 0
    return true
  })
}

/** Standalone encoded images, excluding input-only formats, tile archives, and raw pixel buffers. */
const imageOutputFormatList: availableConvertFormat[] = [
  'avif',
  'gif',
  'heif',
  'jpeg',
  'jpg',
  'jp2',
  'jxl',
  'png',
  'tiff',
  'tif',
  'webp',
]

/** Recognized image extensions eligible for processing, subject to operation-specific exclusions. */
const imageInputFormatList = [
  'jpg',
  'jpeg',
  'png',
  'webp',
  'bmp',
  'tiff',
  'tif',
  'svg',
  'ico',
  'avif',
  'heif',
  'heic',
  'gif',
]

const jpegExifHeader = Buffer.from('Exif\0\0', 'binary')
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const riffHeader = 'RIFF'
const webpHeader = 'WEBP'

/** Bounds of an ISO base media box in the buffer used to parse it; end is exclusive. */
interface BmffBox {
  type: string
  start: number
  size: number
  headerSize: number
  dataStart: number
  end: number
}

/** Half-open byte interval in the original image buffer. */
interface BmffInterval {
  start: number
  end: number
}

/** One item-data extent with a stored index, base-relative offset, and byte length. */
interface IlocExtent {
  index: number
  offset: number
  length: number
}

/** Item location metadata retaining the original construction-method field for serialization. */
interface IlocEntry {
  itemId: number
  constructionMethod: number
  constructionMethodField: number
  dataReferenceIndex: number
  baseOffset: number
  extents: IlocExtent[]
}

/** Parsed item locations and encoded integer widths required to rebuild an iloc box. */
interface IlocParseResult {
  version: number
  flags: Buffer
  offsetSize: number
  lengthSize: number
  baseOffsetSize: number
  indexSize: number
  entries: IlocEntry[]
}

/** Item-information entries retained after identifying EXIF item IDs. */
interface IinfParseResult {
  version: number
  flags: Buffer
  countSize: number
  keptEntries: Buffer[]
  exifItemIds: Set<number>
}

/** EXIF byte ranges and a deferred metadata builder that accepts relocated file positions. */
interface HeifMetaRemovalPlan {
  removedIntervals: BmffInterval[]
  /**
   * Rebuilds metadata after removing EXIF entries and rewrites item locations using the supplied
   * position mapper.
   */
  buildMeta: (shiftPosition: (position: number) => number) => Buffer | undefined
}

/** Returns encoders that can produce image buffers in the installed Sharp build, including aliases. */
export const getAvailableConvertFormats = (): availableConvertFormat[] =>
  imageOutputFormatList.filter(format =>
    Object.values(sharp.format).some(
      ({ id, output }) => output.buffer && (id === format || output.alias?.includes(format)),
    ),
  )

const validOutputFormat = (format: string): format is availableConvertFormat =>
  getAvailableConvertFormats().some(outputFormat => outputFormat === format)

/** Coerces numeric processing settings and supplies defaults, parsing JSON conversion maps if needed. */
function formatOptions(options: IBuildInCompressOptions): IBuildInCompressOptions {
  const formatConvertObj =
    typeof options.formatConvertObj === 'string' ? safeParse(options.formatConvertObj) : options.formatConvertObj
  return {
    quality: forceNumber(options.quality),
    isConvert: options.isConvert || false,
    convertFormat: options.convertFormat || 'jpg',
    isReSize: options.isReSize || false,
    reSizeHeight: forceNumber(options.reSizeHeight),
    reSizeWidth: forceNumber(options.reSizeWidth),
    skipReSizeOfSmallImg: options.skipReSizeOfSmallImg || false,
    isReSizeByPercent: options.isReSizeByPercent || false,
    longEdgeAsHeight: options.longEdgeAsHeight || false,
    reSizePercent: forceNumber(options.reSizePercent),
    isRotate: options.isRotate || false,
    isFlip: options.isFlip || false,
    isFlop: options.isFlop || false,
    rotateDegree: forceNumber(options.rotateDegree),
    picBed: options.picBed || 'smms',
    formatConvertObj: formatConvertObj || {},
  }
}

type SharpFormatOptions = NonNullable<Parameters<Sharp['toFormat']>[1]>

/** Resolves filename aliases to the encoder names accepted by Sharp's public types. */
const getSharpFormat = (format: availableConvertFormat | 'svg'): Parameters<Sharp['toFormat']>[0] =>
  format === 'jpg' ? 'jpeg' : format === 'tif' ? 'tiff' : format

/** Builds the options supported by each output encoder. */
function getSharpFormatOptions(format: availableConvertFormat | 'svg', quality: number): SharpFormatOptions {
  switch (format) {
    case 'jpeg':
    case 'jpg':
      return { quality, mozjpeg: true }
    case 'heif':
      return { quality, compression: 'av1' }
    case 'png':
      // Sharp enables palette quantization even at quality 100 if the option is present.
      return quality < 100 ? { quality, palette: true } : {}
    case 'gif':
      return {}
    default:
      return { quality }
  }
}

/** Rounds valid lossy-quality settings into 1–100, defaulting to 100. */
function getOutputQuality(qualityOption: number | undefined): number {
  if (validParam(qualityOption) && qualityOption! < 100) {
    return Math.min(Math.max(Math.round(qualityOption!), 1), 100)
  }
  return 100
}

type ImageSize = Pick<Metadata, 'width' | 'height'>

/** Scales both displayed dimensions by the configured percentage. */
function applyPercentResize(image: Sharp, options: IBuildInCompressOptions, { width, height }: ImageSize): Sharp {
  if (!validParam(options.reSizePercent)) return image

  return image.resize(
    Math.max(1, Math.round((width * options.reSizePercent!) / 100)),
    Math.max(1, Math.round((height * options.reSizePercent!) / 100)),
    {
      fit: 'inside',
      withoutEnlargement: !!options.skipReSizeOfSmallImg,
    },
  )
}

/** Applies exact dimensions or proportional single-edge resizing with optional enlargement avoidance. */
function applyDimensionResize(image: Sharp, options: IBuildInCompressOptions, { width, height }: ImageSize): Sharp {
  if (!options.isReSize) return image

  const hasHeight = typeof options.reSizeHeight === 'number' && options.reSizeHeight > 0
  const hasWidth = typeof options.reSizeWidth === 'number' && options.reSizeWidth > 0

  if (hasHeight && hasWidth) {
    return image.resize(Math.max(1, Math.round(options.reSizeWidth!)), Math.max(1, Math.round(options.reSizeHeight!)), {
      fit: 'fill',
      withoutEnlargement: !!options.skipReSizeOfSmallImg,
    })
  }

  const isHeightOnly = hasHeight && (typeof options.reSizeWidth !== 'number' || options.reSizeWidth === 0)
  const isWidthOnly = hasWidth && (typeof options.reSizeHeight !== 'number' || options.reSizeHeight === 0)
  if (!isHeightOnly && !isWidthOnly) return image

  if (isHeightOnly) {
    const targetEdge = options.longEdgeAsHeight && width > height ? width : height
    if (!options.skipReSizeOfSmallImg || (options.skipReSizeOfSmallImg && options.reSizeHeight! < targetEdge)) {
      const scaleRatio = options.reSizeHeight! / targetEdge
      return image.resize(Math.max(1, Math.round(width * scaleRatio)), Math.max(1, Math.round(height * scaleRatio)), {
        fit: 'inside',
      })
    }
  }

  if (
    isWidthOnly &&
    (!options.skipReSizeOfSmallImg || (options.skipReSizeOfSmallImg && options.reSizeWidth! < width))
  ) {
    const scaleRatio = options.reSizeWidth! / width
    return image.resize(Math.max(1, Math.round(options.reSizeWidth!)), Math.max(1, Math.round(height * scaleRatio)), {
      fit: 'inside',
    })
  }

  return image
}

/** Adds configured rotation, vertical flip, and horizontal flip operations to the Sharp pipeline. */
function applyTransformOptions(image: Sharp, options: IBuildInCompressOptions): Sharp {
  if (options.isRotate && options.rotateDegree) {
    image = image.rotate(options.rotateDegree, {
      background: { r: 255, g: 255, b: 255, alpha: 0 },
    })
  }
  if (options.isFlip) {
    image = image.flip()
  }
  if (options.isFlop) {
    image = image.flop()
  }
  return image
}

/** Selects a validated conversion output or preserves the original encodable image format. */
function applyOutputFormat(
  image: Sharp,
  options: IBuildInCompressOptions,
  rawFormat: string,
  quality: number,
  compression: Metadata['compression'],
): Sharp {
  if (options.isConvert) {
    const newFormat = getConvertedFormat(options, rawFormat)
    return image.toFormat(getSharpFormat(newFormat), getSharpFormatOptions(newFormat, quality))
  }

  if (rawFormat === 'heic' || rawFormat === 'heif') {
    if (!compression) throw new Error('Cannot preserve HEIF format: unknown source codec')
    // Preserve the source codec; unavailable encoders must report a processing failure.
    return image.heif({ quality, compression })
  }

  if (rawFormat && validOutputFormat(rawFormat)) {
    return image.toFormat(getSharpFormat(rawFormat), getSharpFormatOptions(rawFormat, quality))
  }

  throw new Error(`Cannot preserve image format "${rawFormat}". Enable conversion to a supported output format.`)
}

/**
 * Resizes, transforms, and encodes supported images according to normalized processing settings.
 *
 * @param img - Original image bytes.
 * @param options - Compression, resizing, rotation, and format-conversion settings.
 * @param rawFormat - Source extension, with or without a leading dot.
 * @param logger - Receives processing errors before they are rethrown.
 * @returns Processed bytes, or the original buffer for GIF, unsupported extensions, and SVG without raster conversion.
 */
export async function imageCompress(
  img: Buffer,
  options: IBuildInCompressOptions,
  rawFormat: string,
  logger: ILogger,
): Promise<Buffer> {
  options = formatOptions(options)
  try {
    rawFormat = normalizeImageExt(rawFormat)
    if (!imageInputFormatList.includes(rawFormat) || rawFormat === 'gif') return img
    if (rawFormat === 'svg' && !isNeedCompress(options, rawFormat)) return img
    const { image, size, compression } = await openOrientedImage(img)
    const quality = getOutputQuality(options.quality)
    const resized = options.isReSizeByPercent
      ? applyPercentResize(image, options, size)
      : applyDimensionResize(image, options, size)
    const transformed = applyTransformOptions(resized, options)
    return await applyOutputFormat(transformed, options, rawFormat, quality, compression).toBuffer()
  } catch (error: any) {
    logger.error(`Image process error: ${error}`)
    // Surface processing failures without returning the original bytes as successful output.
    throw error
  }
}

/** Lowercases an image extension and removes its dot for format comparisons. */
const normalizeImageExt = (ext: string): string => {
  return ext.toLowerCase().replace(/^\./, '')
}

/** Recognizes JPEG markers that carry no length-prefixed segment payload. */
function isJpegStandaloneMarker(marker: number): boolean {
  return marker === 0x01 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)
}

/**
 * Removes EXIF-bearing APP1 segments before scan data without re-encoding pixels; malformed segments
 * retain the input.
 */
function stripJpegExif(img: Buffer): Buffer {
  if (img.length < 4 || img[0] !== 0xff || img[1] !== 0xd8) return img

  const chunks: Buffer[] = [img.subarray(0, 2)]
  let offset = 2
  let removed = false

  while (offset < img.length) {
    if (img[offset] !== 0xff) return img

    const markerStart = offset
    while (offset < img.length && img[offset] === 0xff) {
      offset++
    }
    if (offset >= img.length) return img

    const marker = img[offset]
    offset++

    if (marker === 0xda) {
      chunks.push(img.subarray(markerStart))
      return removed ? Buffer.concat(chunks) : img
    }

    if (isJpegStandaloneMarker(marker)) {
      chunks.push(img.subarray(markerStart, offset))
      if (marker === 0xd9) {
        if (offset < img.length) chunks.push(img.subarray(offset))
        return removed ? Buffer.concat(chunks) : img
      }
      continue
    }

    if (offset + 2 > img.length) return img

    const segmentLength = img.readUInt16BE(offset)
    if (segmentLength < 2 || offset + segmentLength > img.length) return img

    const segmentEnd = offset + segmentLength
    const payloadStart = offset + 2
    const hasExifHeader =
      marker === 0xe1 &&
      payloadStart + jpegExifHeader.length <= segmentEnd &&
      img.subarray(payloadStart, payloadStart + jpegExifHeader.length).equals(jpegExifHeader)

    if (hasExifHeader) {
      removed = true
    } else {
      chunks.push(img.subarray(markerStart, segmentEnd))
    }

    offset = segmentEnd
  }

  return removed ? Buffer.concat(chunks) : img
}

/**
 * Drops PNG eXIf chunks while retaining other bytes; incomplete chunk structure returns the original
 * buffer.
 */
function stripPngExif(img: Buffer): Buffer {
  if (img.length < pngSignature.length + 12 || !img.subarray(0, pngSignature.length).equals(pngSignature)) return img

  const chunks: Buffer[] = [img.subarray(0, pngSignature.length)]
  let offset = pngSignature.length
  let removed = false

  while (offset + 12 <= img.length) {
    const chunkStart = offset
    const length = img.readUInt32BE(offset)
    const typeStart = offset + 4
    const dataStart = offset + 8
    const chunkEnd = dataStart + length + 4

    if (chunkEnd > img.length) return img

    const chunkType = img.subarray(typeStart, dataStart).toString('ascii')
    if (chunkType === 'eXIf') {
      removed = true
    } else {
      chunks.push(img.subarray(chunkStart, chunkEnd))
    }

    offset = chunkEnd
    if (chunkType === 'IEND') {
      if (offset < img.length) chunks.push(img.subarray(offset))
      return removed ? Buffer.concat(chunks) : img
    }
  }

  return img
}

/** Drops EXIF chunks and updates the VP8X flags and RIFF length, retaining the input if chunk boundaries are invalid. */
function stripWebpExif(img: Buffer): Buffer {
  if (
    img.length < 12 ||
    img.subarray(0, 4).toString('ascii') !== riffHeader ||
    img.subarray(8, 12).toString('ascii') !== webpHeader
  ) {
    return img
  }

  const chunks: Buffer[] = [Buffer.from(img.subarray(0, 12))]
  let offset = 12
  let removed = false

  while (offset + 8 <= img.length) {
    const chunkStart = offset
    const chunkType = img.subarray(offset, offset + 4).toString('ascii')
    const chunkSize = img.readUInt32LE(offset + 4)
    const chunkDataStart = offset + 8
    const chunkEnd = chunkDataStart + chunkSize
    const paddedChunkEnd = chunkEnd + (chunkSize % 2)

    if (chunkEnd > img.length || paddedChunkEnd > img.length) return img

    if (chunkType === 'EXIF') {
      removed = true
    } else if (chunkType === 'VP8X' && chunkSize >= 10) {
      const vp8xChunk = Buffer.from(img.subarray(chunkStart, paddedChunkEnd))
      vp8xChunk[8] &= ~0x08 // Clear the EXIF feature flag in the first payload byte.
      chunks.push(vp8xChunk)
    } else {
      chunks.push(img.subarray(chunkStart, paddedChunkEnd))
    }

    offset = paddedChunkEnd
  }

  if (!removed || offset !== img.length) return img

  const output = Buffer.concat(chunks)
  output.writeUInt32LE(output.length - 8, 4)
  return output
}

/**
 * Reads a big-endian unsigned field up to eight bytes wide; returns undefined for invalid bounds or
 * unsafe integers.
 */
function readUIntOfSize(buffer: Buffer, offset: number, size: number): number | undefined {
  if (size === 0) return 0
  if (size < 0 || size > 8 || offset + size > buffer.length) return undefined

  let value = 0n
  for (let index = 0; index < size; index++) {
    value = (value << 8n) + BigInt(buffer[offset + index])
  }
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
  return Number(value)
}

/**
 * Writes a big-endian unsigned field when it fits its encoded width; returns false for unsupported
 * values or bounds.
 */
function writeUIntOfSize(buffer: Buffer, offset: number, size: number, value: number): boolean {
  if (size === 0) return true
  if (size < 0 || size > 8 || offset + size > buffer.length || value < 0 || !Number.isSafeInteger(value)) return false

  const maxValue = 1n << (BigInt(size) * 8n)
  let remaining = BigInt(value)
  if (remaining >= maxValue) return false

  for (let index = size - 1; index >= 0; index--) {
    buffer[offset + index] = Number(remaining & 0xffn)
    remaining >>= 8n
  }
  return true
}

/** Parses a bounded box header, including extended sizes and boxes extending to the enclosing limit. */
function readBmffBox(buffer: Buffer, offset: number, limit = buffer.length): BmffBox | undefined {
  if (offset + 8 > limit) return undefined

  let size = buffer.readUInt32BE(offset)
  let headerSize = 8
  if (size === 1) {
    const largeSize = readUIntOfSize(buffer, offset + 8, 8)
    if (!largeSize) return undefined
    size = largeSize
    headerSize = 16
  } else if (size === 0) {
    size = limit - offset
  }

  if (size < headerSize || offset + size > limit) return undefined

  return {
    type: buffer.subarray(offset + 4, offset + 8).toString('ascii'),
    start: offset,
    size,
    headerSize,
    dataStart: offset + headerSize,
    end: offset + size,
  }
}

/**
 * Parses consecutive boxes covering exactly the supplied byte range, or returns undefined on malformed
 * data.
 */
function parseBmffBoxes(buffer: Buffer, start: number, end: number): BmffBox[] | undefined {
  const boxes: BmffBox[] = []
  let offset = start

  while (offset < end) {
    const box = readBmffBox(buffer, offset, end)
    if (!box) return undefined
    boxes.push(box)
    offset = box.end
  }

  return offset === end ? boxes : undefined
}

/** Wraps a payload in a box header, preserving an extended header when requested. */
function buildBmffBox(type: string, payload: Buffer, headerSize = 8): Buffer {
  const output = Buffer.alloc(headerSize + payload.length)
  output.writeUInt32BE(headerSize === 16 ? 1 : output.length, 0)
  output.write(type, 4, 4, 'ascii')
  if (headerSize === 16) output.writeBigUInt64BE(BigInt(output.length), 8)
  payload.copy(output, headerSize)
  return output
}

/**
 * Reads the item ID of an EXIF item-information entry, returning undefined for other or unsupported
 * entries.
 */
function parseInfeExifItemId(entry: Buffer): number | undefined {
  const box = readBmffBox(entry, 0)
  if (!box || box.type !== 'infe' || box.end !== entry.length || box.dataStart + 12 > entry.length) return undefined

  const version = entry[box.dataStart]
  if (version < 2) return undefined

  const itemIdSize = version === 2 ? 2 : 4
  const itemId = readUIntOfSize(entry, box.dataStart + 4, itemIdSize)
  const itemTypeOffset = box.dataStart + 4 + itemIdSize + 2
  if (itemId === undefined || itemTypeOffset + 4 > entry.length) return undefined

  return entry.subarray(itemTypeOffset, itemTypeOffset + 4).toString('ascii') === 'Exif' ? itemId : undefined
}

/**
 * Separates EXIF item IDs from retained item-information entries and validates the declared entry
 * count.
 */
function parseIinfForExifRemoval(payload: Buffer): IinfParseResult | undefined {
  if (payload.length < 6) return undefined

  const version = payload[0]
  const countSize = version === 0 ? 2 : 4
  const entryCount = readUIntOfSize(payload, 4, countSize)
  if (entryCount === undefined) return undefined

  const keptEntries: Buffer[] = []
  const exifItemIds = new Set<number>()
  let offset = 4 + countSize
  let parsedEntryCount = 0

  while (offset < payload.length) {
    const entry = readBmffBox(payload, offset)
    if (!entry || entry.end > payload.length) return undefined

    parsedEntryCount++
    const entryBuffer = Buffer.from(payload.subarray(entry.start, entry.end))
    const exifItemId = parseInfeExifItemId(entryBuffer)
    if (exifItemId === undefined) {
      keptEntries.push(entryBuffer)
    } else {
      exifItemIds.add(exifItemId)
    }
    offset = entry.end
  }

  if (parsedEntryCount !== entryCount) return undefined

  return {
    version,
    flags: Buffer.from(payload.subarray(0, 4)),
    countSize,
    keptEntries,
    exifItemIds,
  }
}

/**
 * Rebuilds item information with retained entries and a corrected count, failing if the count cannot
 * be encoded.
 */
function buildIinfBox(plan: IinfParseResult): Buffer | undefined {
  const header = Buffer.alloc(4 + plan.countSize)
  plan.flags.copy(header, 0)
  if (!writeUIntOfSize(header, 4, plan.countSize, plan.keptEntries.length)) return undefined
  return buildBmffBox('iinf', Buffer.concat([header, ...plan.keptEntries]))
}

/** Parses item locations and variable-width extents, rejecting truncated or unconsumed payload data. */
function parseIloc(payload: Buffer): IlocParseResult | undefined {
  if (payload.length < 8) return undefined

  const version = payload[0]
  const offsetSize = payload[4] >> 4
  const lengthSize = payload[4] & 0x0f
  const baseOffsetSize = payload[5] >> 4
  const indexSize = version === 1 || version === 2 ? payload[5] & 0x0f : 0
  const itemIdSize = version < 2 ? 2 : 4
  const itemCountSize = version < 2 ? 2 : 4
  const itemCount = readUIntOfSize(payload, 6, itemCountSize)
  if (itemCount === undefined) return undefined

  const entries: IlocEntry[] = []
  let offset = 6 + itemCountSize

  for (let itemIndex = 0; itemIndex < itemCount; itemIndex++) {
    const itemId = readUIntOfSize(payload, offset, itemIdSize)
    if (itemId === undefined) return undefined
    offset += itemIdSize

    let constructionMethod = 0
    let constructionMethodField = 0
    if (version === 1 || version === 2) {
      if (offset + 2 > payload.length) return undefined
      constructionMethodField = payload.readUInt16BE(offset)
      constructionMethod = constructionMethodField & 0x0f
      offset += 2
    }

    if (offset + 2 > payload.length) return undefined
    const dataReferenceIndex = payload.readUInt16BE(offset)
    offset += 2

    const baseOffset = readUIntOfSize(payload, offset, baseOffsetSize)
    if (baseOffset === undefined) return undefined
    offset += baseOffsetSize

    if (offset + 2 > payload.length) return undefined
    const extentCount = payload.readUInt16BE(offset)
    offset += 2

    const extents: IlocExtent[] = []
    for (let extentIndex = 0; extentIndex < extentCount; extentIndex++) {
      const index = readUIntOfSize(payload, offset, indexSize)
      if (index === undefined) return undefined
      offset += indexSize

      const extentOffset = readUIntOfSize(payload, offset, offsetSize)
      if (extentOffset === undefined) return undefined
      offset += offsetSize

      const extentLength = readUIntOfSize(payload, offset, lengthSize)
      if (extentLength === undefined) return undefined
      offset += lengthSize

      extents.push({ index, offset: extentOffset, length: extentLength })
    }

    entries.push({
      itemId,
      constructionMethod,
      constructionMethodField,
      dataReferenceIndex,
      baseOffset,
      extents,
    })
  }

  if (offset !== payload.length) return undefined

  return {
    version,
    flags: Buffer.from(payload.subarray(0, 4)),
    offsetSize,
    lengthSize,
    baseOffsetSize,
    indexSize,
    entries,
  }
}

/** Resolves EXIF extents to file byte ranges; unsupported references or missing lengths abort removal. */
function getIlocExifIntervals(parsed: IlocParseResult, exifItemIds: Set<number>): BmffInterval[] | undefined {
  if (parsed.lengthSize === 0) return undefined

  const intervals: BmffInterval[] = []
  for (const entry of parsed.entries) {
    if (!exifItemIds.has(entry.itemId)) continue
    if (entry.constructionMethod !== 0 || entry.dataReferenceIndex !== 0) return undefined

    for (const extent of entry.extents) {
      const start = entry.baseOffset + extent.offset
      const end = start + extent.length
      if (end <= start) return undefined
      intervals.push({ start, end })
    }
  }

  return intervals
}

/**
 * Relocates file-based item extents after EXIF removal, preserving other reference modes.
 *
 * @returns Updated locations, or undefined if the encoded layout cannot represent the relocation.
 */
function getShiftedIlocEntry(
  parsed: IlocParseResult,
  entry: IlocEntry,
  shiftPosition: (position: number) => number,
): IlocEntry | undefined {
  if (entry.constructionMethod !== 0 || entry.dataReferenceIndex !== 0) return entry

  if (parsed.offsetSize > 0) {
    const extents = entry.extents.map(extent => ({
      ...extent,
      offset: shiftPosition(entry.baseOffset + extent.offset),
    }))
    return {
      ...entry,
      baseOffset: 0,
      extents,
    }
  }

  if (entry.extents.length !== 1) return undefined

  return {
    ...entry,
    baseOffset: shiftPosition(entry.baseOffset),
    extents: [
      {
        ...entry.extents[0],
        offset: 0,
      },
    ],
  }
}

/** Serializes one location entry using the original field widths, returning undefined on overflow. */
function buildIlocEntry(parsed: IlocParseResult, entry: IlocEntry): Buffer | undefined {
  const itemIdSize = parsed.version < 2 ? 2 : 4
  const constructionMethodSize = parsed.version === 1 || parsed.version === 2 ? 2 : 0
  const extentSize = parsed.indexSize + parsed.offsetSize + parsed.lengthSize
  const entrySize =
    itemIdSize + constructionMethodSize + 2 + parsed.baseOffsetSize + 2 + entry.extents.length * extentSize
  const output = Buffer.alloc(entrySize)
  let offset = 0

  if (!writeUIntOfSize(output, offset, itemIdSize, entry.itemId)) return undefined
  offset += itemIdSize

  if (constructionMethodSize > 0) {
    output.writeUInt16BE(entry.constructionMethodField, offset)
    offset += constructionMethodSize
  }

  output.writeUInt16BE(entry.dataReferenceIndex, offset)
  offset += 2

  if (!writeUIntOfSize(output, offset, parsed.baseOffsetSize, entry.baseOffset)) return undefined
  offset += parsed.baseOffsetSize

  output.writeUInt16BE(entry.extents.length, offset)
  offset += 2

  for (const extent of entry.extents) {
    if (!writeUIntOfSize(output, offset, parsed.indexSize, extent.index)) return undefined
    offset += parsed.indexSize
    if (!writeUIntOfSize(output, offset, parsed.offsetSize, extent.offset)) return undefined
    offset += parsed.offsetSize
    if (!writeUIntOfSize(output, offset, parsed.lengthSize, extent.length)) return undefined
    offset += parsed.lengthSize
  }

  return output
}

/** Rebuilds item locations without EXIF items and updates remaining file offsets. */
function buildIlocBox(
  parsed: IlocParseResult,
  exifItemIds: Set<number>,
  shiftPosition: (position: number) => number,
): Buffer | undefined {
  const itemCountSize = parsed.version < 2 ? 2 : 4
  const keptEntries = parsed.entries.filter(entry => !exifItemIds.has(entry.itemId))
  const header = Buffer.alloc(6 + itemCountSize)
  parsed.flags.copy(header, 0)
  header[4] = (parsed.offsetSize << 4) | parsed.lengthSize
  header[5] = (parsed.baseOffsetSize << 4) | (parsed.version === 1 || parsed.version === 2 ? parsed.indexSize : 0)
  if (!writeUIntOfSize(header, 6, itemCountSize, keptEntries.length)) return undefined

  const entryBuffers: Buffer[] = []
  for (const entry of keptEntries) {
    const shiftedEntry = getShiftedIlocEntry(parsed, entry, shiftPosition)
    if (!shiftedEntry) return undefined

    const entryBuffer = buildIlocEntry(parsed, shiftedEntry)
    if (!entryBuffer) return undefined
    entryBuffers.push(entryBuffer)
  }

  return buildBmffBox('iloc', Buffer.concat([header, ...entryBuffers]))
}

/**
 * Removes references from or to EXIF items and rebuilds surviving references.
 *
 * @returns Rebuilt bytes, null when no references remain, or undefined for invalid data.
 */
function buildIrefBox(payload: Buffer, exifItemIds: Set<number>): Buffer | null | undefined {
  if (payload.length < 4) return undefined

  const version = payload[0]
  const itemIdSize = version === 0 ? 2 : 4
  const references = parseBmffBoxes(payload, 4, payload.length)
  if (!references) return undefined

  const keptReferences: Buffer[] = []
  for (const reference of references) {
    let offset = reference.dataStart
    const fromItemId = readUIntOfSize(payload, offset, itemIdSize)
    if (fromItemId === undefined) return undefined
    offset += itemIdSize

    if (offset + 2 > reference.end) return undefined
    const referenceCount = payload.readUInt16BE(offset)
    offset += 2

    const keptToItemIds: number[] = []
    for (let index = 0; index < referenceCount; index++) {
      const toItemId = readUIntOfSize(payload, offset, itemIdSize)
      if (toItemId === undefined) return undefined
      offset += itemIdSize
      if (!exifItemIds.has(toItemId)) keptToItemIds.push(toItemId)
    }

    if (offset !== reference.end) return undefined
    if (exifItemIds.has(fromItemId) || keptToItemIds.length === 0) continue

    const referencePayload = Buffer.alloc(itemIdSize + 2 + keptToItemIds.length * itemIdSize)
    let writeOffset = 0
    if (!writeUIntOfSize(referencePayload, writeOffset, itemIdSize, fromItemId)) return undefined
    writeOffset += itemIdSize
    referencePayload.writeUInt16BE(keptToItemIds.length, writeOffset)
    writeOffset += 2

    for (const toItemId of keptToItemIds) {
      if (!writeUIntOfSize(referencePayload, writeOffset, itemIdSize, toItemId)) return undefined
      writeOffset += itemIdSize
    }

    keptReferences.push(buildBmffBox(reference.type, referencePayload))
  }

  if (keptReferences.length === 0) return null

  return buildBmffBox('iref', Buffer.concat([payload.subarray(0, 4), ...keptReferences]))
}

/** Removes EXIF item-property associations while retaining other encoded association entries. */
function buildIpmaBox(payload: Buffer, exifItemIds: Set<number>): Buffer | undefined {
  if (payload.length < 8) return undefined

  const version = payload[0]
  const flags = payload.readUIntBE(1, 3)
  const itemIdSize = version < 1 ? 2 : 4
  const associationSize = (flags & 1) === 1 ? 2 : 1
  const entryCount = payload.readUInt32BE(4)
  const keptEntries: Buffer[] = []
  let offset = 8

  for (let index = 0; index < entryCount; index++) {
    const entryStart = offset
    const itemId = readUIntOfSize(payload, offset, itemIdSize)
    if (itemId === undefined) return undefined
    offset += itemIdSize

    if (offset >= payload.length) return undefined
    const associationCount = payload[offset]
    offset++

    const associationsEnd = offset + associationCount * associationSize
    if (associationsEnd > payload.length) return undefined
    offset = associationsEnd

    if (!exifItemIds.has(itemId)) {
      keptEntries.push(Buffer.from(payload.subarray(entryStart, offset)))
    }
  }

  if (offset !== payload.length) return undefined

  const header = Buffer.alloc(8)
  payload.subarray(0, 4).copy(header, 0)
  header.writeUInt32BE(keptEntries.length, 4)
  return buildBmffBox('ipma', Buffer.concat([header, ...keptEntries]))
}

/** Rebuilds item properties with filtered associations and unchanged unrelated child boxes. */
function buildIprpBox(payload: Buffer, exifItemIds: Set<number>): Buffer | undefined {
  const children = parseBmffBoxes(payload, 0, payload.length)
  if (!children) return undefined

  const childBuffers: Buffer[] = []
  for (const child of children) {
    if (child.type === 'ipma') {
      const ipma = buildIpmaBox(payload.subarray(child.dataStart, child.end), exifItemIds)
      if (!ipma) return undefined
      childBuffers.push(ipma)
    } else {
      childBuffers.push(Buffer.from(payload.subarray(child.start, child.end)))
    }
  }

  return buildBmffBox('iprp', Buffer.concat(childBuffers))
}

/** Plans EXIF item removal and defers metadata serialization until new file offsets are known. */
function createHeifMetaRemovalPlan(img: Buffer, metaBox: BmffBox): HeifMetaRemovalPlan | undefined {
  const metaPayload = img.subarray(metaBox.dataStart, metaBox.end)
  if (metaPayload.length < 4) return undefined

  const children = parseBmffBoxes(metaPayload, 4, metaPayload.length)
  if (!children) return undefined

  let iinfPlan: IinfParseResult | undefined
  let ilocPlan: IlocParseResult | undefined
  for (const child of children) {
    if (child.type === 'iinf') {
      iinfPlan = parseIinfForExifRemoval(metaPayload.subarray(child.dataStart, child.end))
    } else if (child.type === 'iloc') {
      ilocPlan = parseIloc(metaPayload.subarray(child.dataStart, child.end))
    }
  }

  if (!iinfPlan || iinfPlan.exifItemIds.size === 0 || !ilocPlan) return undefined

  const removedIntervals = getIlocExifIntervals(ilocPlan, iinfPlan.exifItemIds)
  if (!removedIntervals || removedIntervals.length === 0) return undefined

  return {
    removedIntervals,
    /**
     * Rebuilds metadata after removing EXIF entries and rewrites item locations using the supplied
     * position mapper.
     */
    buildMeta: (shiftPosition: (position: number) => number): Buffer | undefined => {
      const childBuffers: Buffer[] = []
      for (const child of children) {
        if (child.type === 'iinf') {
          const iinf = buildIinfBox(iinfPlan!)
          if (!iinf) return undefined
          childBuffers.push(iinf)
        } else if (child.type === 'iloc') {
          const iloc = buildIlocBox(ilocPlan!, iinfPlan!.exifItemIds, shiftPosition)
          if (!iloc) return undefined
          childBuffers.push(iloc)
        } else if (child.type === 'iref') {
          const iref = buildIrefBox(metaPayload.subarray(child.dataStart, child.end), iinfPlan!.exifItemIds)
          if (iref === undefined) return undefined
          if (iref) childBuffers.push(iref)
        } else if (child.type === 'iprp') {
          const iprp = buildIprpBox(metaPayload.subarray(child.dataStart, child.end), iinfPlan!.exifItemIds)
          if (!iprp) return undefined
          childBuffers.push(iprp)
        } else {
          childBuffers.push(Buffer.from(metaPayload.subarray(child.start, child.end)))
        }
      }

      return buildBmffBox('meta', Buffer.concat([metaPayload.subarray(0, 4), ...childBuffers]))
    },
  }
}

/** Sorts byte intervals by position and rejects empty, reversed, or overlapping ranges. */
function normalizeIntervals(intervals: BmffInterval[]): BmffInterval[] | undefined {
  const sortedIntervals = [...intervals].sort((a, b) => a.start - b.start)
  let previousEnd = -1

  for (const interval of sortedIntervals) {
    if (interval.end <= interval.start || interval.start < previousEnd) return undefined
    previousEnd = interval.end
  }

  return sortedIntervals
}

/** Creates an offset mapper accounting for metadata-size changes and preceding removed EXIF ranges. */
function createHeifPositionShift(
  metaBox: BmffBox,
  metaDelta: number,
  removedIntervals: BmffInterval[],
): (position: number) => number {
  return (position: number): number => {
    let delta = metaBox.start < position ? metaDelta : 0
    for (const interval of removedIntervals) {
      if (interval.end <= position) {
        delta -= interval.end - interval.start
      }
    }
    return position + delta
  }
}

/** Checks whether a removal range lies wholly inside one media-data payload. */
function isIntervalInsideMdat(interval: BmffInterval, mdatBoxes: BmffBox[]): boolean {
  return mdatBoxes.some(mdatBox => interval.start >= mdatBox.dataStart && interval.end <= mdatBox.end)
}

/** Rebuilds a media-data box without EXIF ranges, retaining header width to keep offset shifts accurate. */
function stripIntervalsFromMdat(img: Buffer, mdatBox: BmffBox, intervals: BmffInterval[]): Buffer {
  const mdatIntervals = intervals.filter(interval => interval.start >= mdatBox.dataStart && interval.end <= mdatBox.end)
  if (mdatIntervals.length === 0) return Buffer.from(img.subarray(mdatBox.start, mdatBox.end))

  const payloadChunks: Buffer[] = []
  let offset = mdatBox.dataStart
  for (const interval of mdatIntervals) {
    if (offset < interval.start) payloadChunks.push(img.subarray(offset, interval.start))
    offset = interval.end
  }
  if (offset < mdatBox.end) payloadChunks.push(img.subarray(offset, mdatBox.end))

  return buildBmffBox('mdat', Buffer.concat(payloadChunks), mdatBox.headerSize)
}

/**
 * Removes supported HEIF-family EXIF items and relocates remaining item data without re-encoding
 * pixels.
 *
 * @returns The original buffer whenever a safe removal plan or offset rewrite cannot be constructed.
 */
function stripHeifExif(img: Buffer): Buffer {
  const boxes = parseBmffBoxes(img, 0, img.length)
  if (!boxes) return img

  // Moving media data can invalidate track, fragment, and segment offsets. We only rewrite iloc.
  if (boxes.some(box => box.type === 'moov' || box.type === 'moof' || box.type === 'sidx')) return img

  const metaBox = boxes.find(box => box.type === 'meta')
  if (!metaBox) return img

  const removalPlan = createHeifMetaRemovalPlan(img, metaBox)
  if (!removalPlan) return img

  const removedIntervals = normalizeIntervals(removalPlan.removedIntervals)
  const mdatBoxes = boxes.filter(box => box.type === 'mdat')
  if (!removedIntervals || !removedIntervals.every(interval => isIntervalInsideMdat(interval, mdatBoxes))) return img

  /** First serialization used to measure metadata-size changes before adjusting absolute item offsets. */
  const preliminaryMeta = removalPlan.buildMeta(position => position)
  if (!preliminaryMeta) return img

  const metaDelta = preliminaryMeta.length - metaBox.size
  const shiftPosition = createHeifPositionShift(metaBox, metaDelta, removedIntervals)
  const finalMeta = removalPlan.buildMeta(shiftPosition)
  if (!finalMeta || finalMeta.length !== preliminaryMeta.length) return img

  const outputBoxes = boxes.map(box => {
    if (box.start === metaBox.start) return finalMeta
    if (box.type === 'mdat') return stripIntervalsFromMdat(img, box, removedIntervals)
    return Buffer.from(img.subarray(box.start, box.end))
  })

  return Buffer.concat(outputBoxes)
}

/**
 * Resolves per-extension conversion rules, preserving GIF and SVG identity rules and substituting JPEG
 * for Imgur WebP output. SVG is a passthrough target only for SVG input, never an encoder format.
 */
export function getConvertedFormat(
  options: IBuildInCompressOptions | undefined,
  rawFormat: string,
): availableConvertFormat | 'svg' {
  options = formatOptions(options || {})
  rawFormat = normalizeImageExt(rawFormat)
  if (rawFormat === 'gif') return 'gif'
  let newFormat = options?.convertFormat || 'jpg'
  if (options?.formatConvertObj && Object.keys(options.formatConvertObj).length > 0) {
    const formatConvertObj = options.formatConvertObj
    const formatConvertObjKeys = Object.keys(formatConvertObj)
    if (formatConvertObjKeys.includes(rawFormat)) {
      newFormat = formatConvertObj[rawFormat]
    }
  }
  if (typeof newFormat !== 'string') throw new Error('Image output format must be a supported format name')
  const normalizedFormat = normalizeImageExt(newFormat)
  if (rawFormat === 'svg' && normalizedFormat === 'svg') return 'svg'
  if (!validOutputFormat(normalizedFormat)) {
    throw new Error(
      `Unsupported image output format "${normalizedFormat}". Supported formats: ${getAvailableConvertFormats().join(', ')}`,
    )
  }
  if (options?.picBed === 'imgur' && normalizedFormat === 'webp') {
    return 'jpg'
  }
  return normalizedFormat
}

/** Checks whether watermarking is enabled for a recognized non-SVG image extension. */
export const isNeedAddWatermark = (
  watermarkOptions: IBuildInWaterMarkOptions | undefined,
  fileExt: string,
): boolean => {
  fileExt = normalizeImageExt(fileExt)
  return (
    !!watermarkOptions &&
    !!watermarkOptions.isAddWatermark &&
    imageInputFormatList.includes(fileExt) &&
    fileExt !== 'svg'
  )
}

/**
 * Checks whether normalized settings request a transform, resize, quality reduction, or format change.
 * Omitting the extension checks whether any supported image format could require compression.
 * SVG inputs require an explicit raster conversion before any processing can be applied.
 */
export const isNeedCompress = (compressOptions: IBuildInCompressOptions | undefined, fileExt?: string): boolean => {
  if (fileExt === undefined) {
    // Validate conversion targets against actual inputs, rather than hypothetical source extensions.
    return (
      !!compressOptions?.isConvert || imageInputFormatList.some(extension => isNeedCompress(compressOptions, extension))
    )
  }
  fileExt = normalizeImageExt(fileExt)
  if (!imageInputFormatList.includes(fileExt) || !compressOptions) return false
  if (fileExt === 'svg' && (!compressOptions.isConvert || getConvertedFormat(compressOptions, fileExt) === 'svg')) {
    return false
  }

  const {
    quality,
    isReSizeByPercent,
    reSizePercent,
    isReSize,
    reSizeHeight,
    reSizeWidth,
    isRotate,
    rotateDegree,
    isConvert,
    isFlip,
    isFlop,
  } = formatOptions(compressOptions)

  if (validParam(quality) && quality! < 100 && (fileExt !== 'svg' || isConvert)) return true
  if (isReSizeByPercent && validParam(reSizePercent)) return true
  if (
    isReSize &&
    ((typeof reSizeHeight === 'number' && reSizeHeight > 0) || (typeof reSizeWidth === 'number' && reSizeWidth > 0))
  ) {
    return true
  }
  if (isRotate && rotateDegree) return true
  if (isFlip || isFlop) return true
  if (isConvert) {
    const newFormat = getConvertedFormat(compressOptions, fileExt)
    return normalizeImageExt(fileExt) !== normalizeImageExt(newFormat)
  }
  return false
}

/**
 * Removes supported EXIF metadata without re-encoding image pixels.
 *
 * @param img - Original encoded image bytes.
 * @param fileExt - Source extension, with or without a leading dot.
 * @returns Updated bytes, or the original buffer for unsupported formats or layouts that cannot be
 * safely rewritten.
 */
export const removeExif = async (img: Buffer, fileExt: string): Promise<Buffer> => {
  fileExt = normalizeImageExt(fileExt)
  if (!imageInputFormatList.includes(fileExt) || fileExt === 'svg') return img

  if (fileExt === 'jpg' || fileExt === 'jpeg') return stripJpegExif(img)
  if (fileExt === 'png') return stripPngExif(img)
  if (fileExt === 'webp') return stripWebpExif(img)
  if (fileExt === 'avif' || fileExt === 'heic' || fileExt === 'heif') return stripHeifExif(img)

  return img
}
