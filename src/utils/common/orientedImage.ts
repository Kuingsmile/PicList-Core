import sharp from 'sharp'

/** Opens an image for processing and reports the dimensions of one output frame before resizing. */
export async function openOrientedImage(input: Buffer) {
  const image = sharp(input, { animated: true })
  const metadata = await image.metadata()
  const multiPage = (metadata.pages ?? 1) > 1
  // Sharp stacks frames vertically. A quarter-turn is unsupported and a half-turn reverses frame order.
  if (!multiPage) image.autoOrient()
  const size = multiPage
    ? { width: metadata.width, height: metadata.pageHeight ?? metadata.height }
    : metadata.autoOrient
  return { image, size, multiPage, compression: metadata.compression }
}
