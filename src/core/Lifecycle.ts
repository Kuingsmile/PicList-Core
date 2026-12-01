import { EventEmitter } from 'node:events'
import path from 'node:path'

import axios from 'axios'
import fs from 'fs-extra'
import { ensureDirSync } from 'fs-extra/esm'
import heicConvert from 'heic-convert'
import { cloneDeep } from 'lodash-es'
import sharp from 'sharp'

import {
  IBuildInCompressOptions,
  IBuildInListItem,
  IBuildInSkipProcessOptions,
  IBuildInWaterMarkOptions,
  IImgInfo,
  ILifecyclePlugins,
  IPathTransformedImgInfo,
  IPicGo,
  IPlugin,
  IStringKeyMap,
  Undefinable,
} from '../types'
import {
  getConvertedFormat,
  getFSFile,
  getImageTypeByMagicNumber,
  getTreatedCompressOptions,
  getTreatedWaterMarkOptions,
  getURLFile,
  handleUrlEncode,
  imageAddWaterMark,
  imageCompress,
  isNeedAddWatermark,
  isNeedCompress,
  isUrl,
  removeExif,
  renameFileNameWithCustomString,
  safeParse,
} from '../utils/common'
import { selectWatermark } from '../utils/common/watermark'
import { createContext } from '../utils/createContext'
import { IBuildInEvent } from '../utils/enum'
import { cachePreprocessedInput, clearPreprocessedInputs } from '../utils/preprocessedInput'
import { ScriptHandler } from '../utils/runScripts'
import { UploadProgress } from '../utils/uploadProgress'

// Constants
const MESSAGES = {
  WATERMARK: 'Add watermark to image',
  COMPRESS: 'Compress or convert image',
  REMOVE_EXIF: 'Remove exif info',
  DOWNLOAD_TTF: 'Download ttf file',
  DOWNLOAD_TTF_SUCCESS: 'Download ttf file successfully',
  DOWNLOAD_TTF_FAILED: 'Download ttf file failed',
  DOWNLOAD_TTF_SKIP: 'Download ttf file failed, skip add watermark',
} as const

/** Archive extensions excluded from image processing unless a configured list overrides them. */
const DEFAULT_SKIP_EXTENSIONS = ['zip', 'rar', '7z', 'tar', 'gz', 'tar.gz', 'tar.bz2', 'tar.xz']
const TTF_FILE_URL = 'https://release.piclist.cn/simhei.ttf'
const TTF_DOWNLOAD_TIMEOUT_MS = 10000
const DEFAULT_UPLOADER = 'smms'
const PROCESSING_CONCURRENCY = 4

/** Processed bytes paired with the extension selected by the encoding step. */
interface ProcessedImage {
  buffer: Buffer
  extension: string
}

const getBuildInListItem = (buildInList: IBuildInListItem[], id: string): IBuildInListItem | undefined =>
  buildInList.find(item => item.id === id)

/** Selects uploader-specific exclusions before global exclusions, falling back to archive defaults. */
const resolveSkipProcessExtList = (idSpecificExtList?: string, globalExtList?: string): string[] => {
  if (idSpecificExtList) return idSpecificExtList.split(',').map((item: string) => item.trim())
  if (globalExtList) return globalExtList.split(',').map((item: string) => item.trim())
  return DEFAULT_SKIP_EXTENSIONS
}

/** Normalizes configured extensions into lowercase, dot-prefixed values for exact membership checks. */
const createSkipExtensionSet = (extensions: string[]): Set<string> =>
  new Set(
    extensions.map((item: string) => {
      const formattedItem = item.trim().toLowerCase()
      return formattedItem.startsWith('.') ? formattedItem : `.${formattedItem}`
    }),
  )

/** Uses the filename extension when present, otherwise identifies supported image bytes. */
const getLocalFileExtension = (filePath: string, fileBuffer: Buffer): string => {
  const extFromPath = path.extname(filePath)
  if (extFromPath) return extFromPath
  return getImageTypeByMagicNumber(fileBuffer) || extFromPath
}

/** Coordinates preprocessing, plugin stages, upload events, and temporary-file ownership. */
export class Lifecycle extends EventEmitter {
  private readonly ctx: IPicGo
  private fontDownload?: Promise<boolean>
  ttfPath: string

  /** Binds the lifecycle to its client and prepares image-processing directories. */
  constructor(ctx: IPicGo) {
    super()
    this.ctx = ctx
    this.ttfPath = path.join(ctx.baseDir, 'assets', 'simhei.ttf')
    this.initializeDirs()
  }

  /** Creates staging directories without removing files owned by another active client. */
  private initializeDirs(): void {
    ensureDirSync(path.join(this.ctx.baseDir, 'imgTemp'))
    ensureDirSync(path.join(this.ctx.baseDir, 'piclistTemp'))
  }

  /** Ensures the default watermark font exists, returning false and logging when download fails. */
  private async downloadTTF(): Promise<boolean> {
    this.fontDownload ??= this.fetchTTF().finally(() => {
      this.fontDownload = undefined
    })
    return this.fontDownload
  }

  /** Publishes the font only after its download is complete, sharing in-flight work across images. */
  private async fetchTTF(): Promise<boolean> {
    let stagingDirectory: string | undefined
    try {
      await fs.ensureDir(path.dirname(this.ttfPath))
      if ((await fs.stat(this.ttfPath).catch(() => undefined))?.size) return true

      this.ctx.log.info(MESSAGES.DOWNLOAD_TTF)
      const res = await axios.get(TTF_FILE_URL, {
        responseType: 'arraybuffer',
        timeout: TTF_DOWNLOAD_TIMEOUT_MS,
        signal: AbortSignal.timeout(TTF_DOWNLOAD_TIMEOUT_MS),
      })
      if (!res.data?.byteLength) throw new Error('Downloaded font is empty')
      stagingDirectory = await fs.mkdtemp(path.join(path.dirname(this.ttfPath), 'font-'))
      const stagedFont = path.join(stagingDirectory, 'simhei.ttf')
      await fs.writeFile(stagedFont, res.data)
      await fs.rename(stagedFont, this.ttfPath)
      this.ctx.log.info(MESSAGES.DOWNLOAD_TTF_SUCCESS)
      return true
    } catch (_e: any) {
      this.ctx.log.error(MESSAGES.DOWNLOAD_TTF_FAILED)
      return false
    } finally {
      if (stagingDirectory) await fs.remove(stagingDirectory).catch(() => {})
    }
  }

  /**
   * Combines global and uploader-profile processing options and normalizes format-conversion mappings.
   */
  private getProcessingOptions(ctx: IPicGo): {
    compressOptions: Undefinable<IBuildInCompressOptions>
    watermarkOptions: Undefinable<IBuildInWaterMarkOptions>
  } {
    const compressOptionsGlobal = ctx.getConfig<Undefinable<IBuildInCompressOptions>>('buildIn.compress')
    const watermarkOptionsGlobal = ctx.getConfig<Undefinable<IBuildInWaterMarkOptions>>('buildIn.watermark')
    const buildInList = ctx.getConfig<Undefinable<IBuildInListItem[]>>('buildIn.list') || ([] as IBuildInListItem[])

    const uploaderType = this.getUploaderType(ctx)
    const buildInListItem = getBuildInListItem(buildInList, uploaderType.id)
    const idSpecificCompressConfig = buildInListItem?.compress || {}
    const idSpecificWatermarkConfig = buildInListItem?.watermark || {}

    if (compressOptionsGlobal) {
      compressOptionsGlobal.picBed = uploaderType.picBed
      compressOptionsGlobal.id = uploaderType.id
      const formatConvertObj =
        typeof compressOptionsGlobal.formatConvertObj === 'string'
          ? safeParse(compressOptionsGlobal.formatConvertObj)
          : compressOptionsGlobal.formatConvertObj
      compressOptionsGlobal.formatConvertObj = formatConvertObj
    }

    if (watermarkOptionsGlobal) {
      watermarkOptionsGlobal.picBed = uploaderType.picBed
      watermarkOptionsGlobal.id = uploaderType.id
    }

    const treatedCompressOptions = getTreatedCompressOptions(
      compressOptionsGlobal,
      idSpecificCompressConfig,
      uploaderType.picBed,
      uploaderType.id,
    )
    const treatedWatermarkOptions = getTreatedWaterMarkOptions(
      watermarkOptionsGlobal,
      idSpecificWatermarkConfig,
      uploaderType.picBed,
      uploaderType.id,
    )

    return { compressOptions: treatedCompressOptions, watermarkOptions: treatedWatermarkOptions }
  }

  /** Resolves the selected uploader and profile, falling back to the legacy selector and then SM.MS. */
  getUploaderType(ctx: IPicGo): {
    picBed: string
    id: string
    config?: IStringKeyMap<any>
  } {
    const picBed =
      ctx.getConfig<Undefinable<string>>('picBed.uploader') ||
      ctx.getConfig<Undefinable<string>>('picBed.current') ||
      DEFAULT_UPLOADER
    const picBedConfig = ctx.getConfig<Undefinable<IStringKeyMap<string>>>(`picBed.${picBed}`) || {}
    const id = picBedConfig._id || ''
    return { picBed, id, config: picBedConfig }
  }

  /** Builds the effective image-processing exclusion set for the selected uploader profile. */
  private getSkipExtensions(ctx: IPicGo): Set<string> {
    const skipProcessGlobal = ctx.getConfig<Undefinable<IBuildInSkipProcessOptions>>('buildIn.skipProcess') || {}
    const buildInList = ctx.getConfig<Undefinable<IBuildInListItem[]>>('buildIn.list') || ([] as IBuildInListItem[])
    const uploaderType = this.getUploaderType(ctx)
    const idSpecificSkipProcessConfig = getBuildInListItem(buildInList, uploaderType.id)?.skipProcess || {}
    const skipProcessExtList = resolveSkipProcessExtList(
      idSpecificSkipProcessConfig.skipProcessExtList,
      skipProcessGlobal.skipProcessExtList,
    )

    return createSkipExtensionSet(skipProcessExtList)
  }

  // Main lifecycle methods
  /**
   * Runs an action and removes its registered temporary directories even when it fails.
   *
   * @param action - Receives a mutable directory list; append only directories owned by this
   * operation.
   * @returns The action result; cleanup failures are logged without replacing it.
   */
  async withTempFileCleanup<T>(action: (tempDirs: string[]) => Promise<T>): Promise<T> {
    const tempDirs: string[] = []
    try {
      return await action(tempDirs)
    } finally {
      await Promise.all(
        tempDirs.map(async tempDir => {
          try {
            await fs.remove(tempDir)
          } catch (_error) {
            this.ctx.log.warn('Failed to clean up processed upload files')
          }
        }),
      )
    }
  }

  /**
   * Runs an upload lifecycle using a derived context and returns its resulting state.
   *
   * @param input - Inputs for the configured transformer, or processed image records when skipping
   * processing.
   * @param skipProcess - Reuses processed records and runs only upload and after-upload stages.
   * @param tempDirs - Optional shared directory list whose caller owns cleanup; omitted for automatic
   * cleanup.
   * @returns The derived context, including partial output on failure unless debug mode rethrows.
   */
  async start(
    input: any[],
    skipProcess = false,
    tempDirs?: string[],
    destination: 'primary' | 'secondary' = 'primary',
  ): Promise<IPicGo> {
    // Secondary uploads share ownership until all upload hooks and scripts finish.
    if (!tempDirs) return this.withTempFileCleanup(dirs => this.start(input, skipProcess, dirs, destination))

    const ctx = createContext(this.ctx)
    const progress = new UploadProgress(ctx, destination)
    try {
      progress.preparing()
      if (!Array.isArray(input)) throw new Error('Input must be an array.')

      this.initializeContext(ctx, input)

      if (skipProcess) {
        await this.handleSkipProcess(ctx, progress)
      } else {
        await this.executeLifecycle(ctx, tempDirs, progress)
      }
      progress.finish()
      return ctx
    } catch (e: any) {
      progress.finish(true)
      return this.handleError(ctx, e)
    } finally {
      clearPreprocessedInputs(ctx)
    }
  }

  /** Resets per-upload arrays and snapshots original inputs on a derived context. */
  private initializeContext(ctx: IPicGo, input: any[]): void {
    ctx.input = [...input]
    ctx.output = [] as IImgInfo[]
    ctx.processedInput = [] as any[]
    ctx.rawInputPath = [] as string[]
    ctx.rawInput = cloneDeep(input)
  }

  /** Uploads already processed records and runs upload and after-upload scripts and hooks. */
  private async handleSkipProcess(ctx: IPicGo, progress: UploadProgress): Promise<IPicGo> {
    const handler = new ScriptHandler(ctx)
    await handler.refreshCache()
    ctx.output = ctx.input
    await this.doUpload(ctx, progress)
    await handler.runStage('upload')
    ctx.input = ctx.rawInput
    await this.afterUpload(ctx)
    await handler.runStage('afterUpload')
    return ctx
  }

  /** Runs processing, transformation, renaming, upload, and corresponding script stages in order. */
  private async executeLifecycle(ctx: IPicGo, tempDirs: string[], progress: UploadProgress): Promise<IPicGo> {
    const handler = new ScriptHandler(ctx)
    await handler.refreshCache()
    await this.preprocess(ctx, tempDirs)
    await handler.runStage('preProcess')
    await this.beforeTransform(ctx)
    await handler.runStage('beforeTransform')
    await this.doTransform(ctx)
    await handler.runStage('transform')
    await this.buildInRename(ctx)
    await this.beforeUpload(ctx)
    await handler.runStage('beforeUpload')
    ctx.processedInput = cloneDeep(ctx.output)
    await this.doUpload(ctx, progress)
    await handler.runStage('upload')
    ctx.input = ctx.rawInput
    await this.afterUpload(ctx)
    await handler.runStage('afterUpload')
    return ctx
  }

  /** Emits failure events and logs the error, rethrowing only when debug mode is enabled. */
  private handleError(ctx: IPicGo, error: any): IPicGo {
    ctx.log.warn(IBuildInEvent.FAILED)
    ctx.emit(IBuildInEvent.FAILED, error)
    ctx.log.error(error)

    if (ctx.getConfig<Undefinable<string>>('debug')) {
      throw error
    }
    return ctx
  }

  // Processing methods
  /** Resolves processing settings, announces progress, and prepares processed files or source paths. */
  private async preprocess(ctx: IPicGo, tempDirs: string[]): Promise<IPicGo> {
    const { compressOptions, watermarkOptions } = this.getProcessingOptions(ctx)
    const skipExtensions = this.getSkipExtensions(ctx)

    ctx.emit(IBuildInEvent.BEFORE_TRANSFORM, ctx)
    ctx.log.info('Pre-processing images, please wait...')

    if (isNeedCompress(compressOptions) || compressOptions?.isRemoveExif || watermarkOptions?.isAddWatermark) {
      const tempFilePath = path.join(ctx.baseDir, 'piclistTemp')
      await this.processImages(ctx, tempFilePath, compressOptions, watermarkOptions, skipExtensions, tempDirs)
    } else {
      this.initializeRawInputPaths(ctx)
    }
    return ctx
  }

  /** Retains original input paths when no image-processing pass is required. */
  private initializeRawInputPaths(ctx: IPicGo): void {
    for (const item of ctx.input) {
      ctx.rawInputPath.push(item)
    }
  }

  /** Settles concurrent processing before surfacing failures and preventing an unprocessed upload. */
  private async processImages(
    ctx: IPicGo,
    tempFilePath: string,
    compressOptions: Undefinable<IBuildInCompressOptions>,
    watermarkOptions: Undefinable<IBuildInWaterMarkOptions>,
    skipExtensions: Set<string>,
    tempDirs: string[],
  ): Promise<void> {
    await fs.ensureDir(tempFilePath)
    const uploadTempPath = await fs.mkdtemp(path.join(tempFilePath, 'upload-'))
    tempDirs.push(uploadTempPath)
    const inputs = [...ctx.input]
    let nextIndex = 0
    let firstFailure: { index: number; reason: unknown } | undefined
    await Promise.all(
      Array.from({ length: Math.min(PROCESSING_CONCURRENCY, inputs.length) }, async () => {
        // Bound decoded images and remote downloads in memory while retaining input order.
        while (nextIndex < inputs.length) {
          const index = nextIndex++
          try {
            const inputTempPath = path.join(uploadTempPath, index.toString())
            await fs.ensureDir(inputTempPath)
            await this.processImage(
              inputs[index],
              index,
              ctx,
              inputTempPath,
              compressOptions,
              watermarkOptions,
              skipExtensions,
            )
          } catch (reason) {
            // A failed input must not prevent this worker from visiting the rest of the batch.
            if (!firstFailure || index < firstFailure.index) firstFailure = { index, reason }
          }
        }
      }),
    )
    if (firstFailure) throw firstFailure.reason
  }

  /**
   * Loads an input once, replacing its path after processing or retaining its bytes for transformation.
   */
  private async processImage(
    item: string,
    index: number,
    ctx: IPicGo,
    tempFilePath: string,
    compressOptions: Undefinable<IBuildInCompressOptions>,
    watermarkOptions: Undefinable<IBuildInWaterMarkOptions>,
    skipExtensions: Set<string>,
  ): Promise<void> {
    if (typeof item !== 'string') return
    const itemIsUrl = isUrl(item)
    ctx.rawInputPath[index] = item
    const info = itemIsUrl ? await getURLFile(item, ctx) : await getFSFile(item)

    try {
      if (!info.success || !info.buffer) return

      const extension = itemIsUrl ? info.extname || '' : getLocalFileExtension(item, info.buffer)
      const shouldSkipExtension = skipExtensions.has(extension.toLowerCase())
      const processedImage = await this.applyProcessing(
        info.buffer,
        extension,
        compressOptions,
        watermarkOptions,
        shouldSkipExtension,
        item,
        tempFilePath,
        ctx,
        info.fileName,
      )

      if (processedImage) {
        await this.saveProcessedImage(item, index, ctx, tempFilePath, processedImage, extension, itemIsUrl, info)
      }
    } finally {
      // A skipped or failed transform must reuse the same source snapshot, even for one-use URLs.
      if (ctx.input[index] === item) cachePreprocessedInput(ctx, index, item, info)
    }
  }

  /**
   * Applies compression before watermarking, or strips EXIF when no prior step produced output.
   *
   * @returns Processed bytes and their output extension, or undefined when no replacement was produced.
   */
  private async applyProcessing(
    fileBuffer: Buffer,
    extension: string,
    compressOptions: Undefinable<IBuildInCompressOptions>,
    watermarkOptions: Undefinable<IBuildInWaterMarkOptions>,
    shouldSkipExtension: boolean,
    item: string,
    tempFilePath: string,
    ctx: IPicGo,
    fileName?: string,
  ): Promise<ProcessedImage | undefined> {
    if (shouldSkipExtension) return undefined

    let transformedBuffer: Buffer | undefined
    let outputExtension = extension

    // Apply compression
    if (isNeedCompress(compressOptions, extension)) {
      const compressedImage = await this.compressImage(fileBuffer, extension, compressOptions!, item, tempFilePath, ctx)
      transformedBuffer = compressedImage.buffer
      outputExtension = compressedImage.extension
    }

    // Apply watermark
    if (isNeedAddWatermark(watermarkOptions, extension)) {
      transformedBuffer =
        (await this.addWatermark(transformedBuffer ?? fileBuffer, watermarkOptions!, ctx, fileName)) ??
        transformedBuffer
    }

    // Remove EXIF if needed
    if (!transformedBuffer && compressOptions?.isRemoveExif) {
      ctx.log.info(MESSAGES.REMOVE_EXIF)
      transformedBuffer = await removeExif(fileBuffer, extension)
      outputExtension = extension
    }

    return transformedBuffer ? { buffer: transformedBuffer, extension: outputExtension } : undefined
  }

  /** Returns encoded bytes when watermarking succeeds, or undefined when it skips or fails. */
  private async addWatermark(
    fileBuffer: Buffer,
    options: IBuildInWaterMarkOptions,
    ctx: IPicGo,
    fileName?: string,
  ): Promise<Buffer | undefined> {
    const watermarkOptions = selectWatermark(options)
    if (!watermarkOptions) return undefined
    if (!(watermarkOptions.watermarkFontPath || watermarkOptions.watermarkType === 'image')) {
      const downloadTTFRet = await this.downloadTTF()
      if (!downloadTTFRet) {
        this.ctx.log.warn(MESSAGES.DOWNLOAD_TTF_SKIP)
        return undefined
      }
    }

    ctx.log.info(MESSAGES.WATERMARK)
    const watermarked = await imageAddWaterMark(fileBuffer, watermarkOptions, this.ttfPath, ctx.log, fileName)
    // The helper returns its input on failure. Let pending EXIF removal run in that case.
    return watermarked === fileBuffer ? undefined : watermarked
  }

  /** Uses JPEG intermediates only for explicitly requested local HEIC and HEIF conversions. */
  private async compressImage(
    fileBuffer: Buffer,
    extension: string,
    compressOptions: IBuildInCompressOptions,
    item: string,
    tempFilePath: string,
    ctx: IPicGo,
  ): Promise<ProcessedImage> {
    ctx.log.info(MESSAGES.COMPRESS)
    const normalizedExtension = extension.toLowerCase()

    if (
      compressOptions.isConvert &&
      !isUrl(item) &&
      (normalizedExtension === '.heic' || normalizedExtension === '.heif')
    ) {
      return await this.convertHeicAndCompress(fileBuffer, item, extension, tempFilePath, compressOptions, ctx)
    }

    return {
      buffer: await imageCompress(fileBuffer, compressOptions, extension, ctx.log),
      extension: compressOptions.isConvert ? getConvertedFormat(compressOptions, extension) : extension,
    }
  }

  /** Converts HEIC bytes to JPEG, stages the intermediate file, and applies compression settings. */
  private async convertHeicAndCompress(
    fileBuffer: Buffer,
    item: string,
    extension: string,
    tempFilePath: string,
    compressOptions: IBuildInCompressOptions,
    ctx: IPicGo,
  ): Promise<ProcessedImage> {
    const convertedBuffer = await this.convertHeicToJpegBuffer(fileBuffer)
    const tempHeicConvertFile = path.join(tempFilePath, `${path.basename(item, extension)}.jpg`)
    await fs.writeFile(tempHeicConvertFile, convertedBuffer)
    const outputFormat = getConvertedFormat(compressOptions, extension)
    // Resolve source-specific rules before the JPEG intermediate can select a different conversion.
    const outputOptions = { ...compressOptions, formatConvertObj: { jpg: outputFormat } }
    return {
      buffer: await imageCompress(convertedBuffer, outputOptions, '.jpg', ctx.log),
      extension: outputFormat,
    }
  }

  /** Converts HEIC to JPEG with Sharp, falling back to heic-convert if Sharp fails. */
  private async convertHeicToJpegBuffer(fileBuffer: Buffer): Promise<Buffer> {
    try {
      return await sharp(fileBuffer, { animated: true })
        .jpeg({
          quality: 100,
        })
        .toBuffer()
    } catch (_sharpError) {
      const heicResult = await heicConvert({
        buffer: fileBuffer,
        format: 'JPEG',
        quality: 1,
      })
      return Buffer.from(heicResult)
    }
  }

  /** Writes processed bytes under the converted filename and updates lifecycle input and source paths. */
  private async saveProcessedImage(
    item: string,
    index: number,
    ctx: IPicGo,
    tempFilePath: string,
    processedImage: ProcessedImage,
    extension: string,
    itemIsUrl: boolean,
    info: IPathTransformedImgInfo,
  ): Promise<void> {
    let newExt = processedImage.extension
    newExt = newExt.startsWith('.') ? newExt : `.${newExt}`

    const fileName = itemIsUrl ? `${this.getFileBaseName(info)}${newExt}` : `${path.basename(item, extension)}${newExt}`
    const tempFile = path.join(tempFilePath, fileName)

    ctx.rawInputPath[index] = path.join(path.dirname(item), fileName)

    await fs.writeFile(tempFile, processedImage.buffer)
    ctx.input[index] = tempFile
  }

  /** Derives a remote image basename, falling back to the current timestamp when none is available. */
  private getFileBaseName(info: IPathTransformedImgInfo): string {
    return info.fileName ? path.basename(info.fileName, path.extname(info.fileName)) : new Date().getTime().toString()
  }

  // Rename functionality
  /** Applies merged rename rules while preserving the association with each original input. */
  private async buildInRename(ctx: IPicGo): Promise<IPicGo> {
    const uploaderType = this.getUploaderType(ctx)
    const globalRenameConfig = ctx.getConfig<any>('buildIn.rename') || {}
    const buildInList = ctx.getConfig<Undefinable<IBuildInListItem[]>>('buildIn.list') || ([] as IBuildInListItem[])
    const idSpecificRenameConfig = buildInList.find(item => item.id === uploaderType.id)?.rename || {}
    const renameConfig = {
      ...globalRenameConfig,
      ...idSpecificRenameConfig,
    }
    if (!renameConfig.enable) return ctx

    const format = renameConfig.format || '{filename}'
    ctx.output = ctx.output.map((item: IImgInfo, index: number) => {
      let fileName = item.fileName
      if (format) {
        const originalInput = ctx.rawInputPath[item.inputIndex ?? index]
        // Buffers have no source path, and URL query strings must never become filename extensions.
        const sourcePath =
          typeof originalInput !== 'string'
            ? item.fileName || ''
            : isUrl(originalInput)
              ? path.join(path.dirname(new URL(originalInput).pathname), item.fileName || '')
              : originalInput
        fileName = renameFileNameWithCustomString(
          sourcePath,
          format,
          undefined,
          item.base64Image ? item.base64Image : item.buffer,
        )
        fileName = fileName.replace(/\/+/g, '/')
        if (fileName.slice(-1) === '/') {
          fileName = fileName + index.toString()
        }
      }
      item.fileName = fileName
      return item
    })
    return ctx
  }

  /** Awaits all registered hooks that prepare inputs before transformation. */
  private async beforeTransform(ctx: IPicGo): Promise<IPicGo> {
    await this.handlePlugins(ctx.helper.beforeTransformPlugins, ctx)
    return ctx
  }

  /** Runs the selected transformer, falling back to the built-in path transformer if unavailable. */
  private async doTransform(ctx: IPicGo): Promise<IPicGo> {
    const type = ctx.getConfig<Undefinable<string>>('picBed.transformer') || 'path'
    let transformer = ctx.helper.transformer.get(type)
    let currentTransformer = type

    if (!transformer) {
      transformer = ctx.helper.transformer.get('path')
      currentTransformer = 'path'
      ctx.log.warn(`Can't find transformer - ${type}, switch to default transformer - path`)
    }

    ctx.log.info(`Transforming... Current transformer is [${currentTransformer}]`)
    await transformer?.handle(ctx)
    return ctx
  }

  /** Announces upload preparation and awaits all before-upload hooks. */
  private async beforeUpload(ctx: IPicGo): Promise<IPicGo> {
    ctx.log.info('Before upload')
    ctx.emit(IBuildInEvent.BEFORE_UPLOAD, ctx)
    await this.handlePlugins(ctx.helper.beforeUploadPlugins, ctx)
    return ctx
  }

  /** Runs the selected uploader or SM.MS fallback and records its type on each output image. */
  private async doUpload(ctx: IPicGo, progress: UploadProgress): Promise<IPicGo> {
    if (ctx.output.length === 0) throw new Error('No files could be prepared for upload')
    const uploaderType = this.getUploaderType(ctx)
    let uploader = ctx.helper.uploader.get(uploaderType.picBed)
    let currentUploader = uploaderType.picBed
    if (!uploader) {
      ctx.log.warn(`Can't find uploader - ${currentUploader}, switch to default uploader - ${DEFAULT_UPLOADER}`)
      currentUploader = DEFAULT_UPLOADER
      uploader = ctx.helper.uploader.get(DEFAULT_UPLOADER)
    }

    ctx.log.info(
      `Uploading... Current uploader is [${currentUploader}] with config id [${uploaderType.id || 'default'}]`,
    )
    progress.start(ctx.output)
    await uploader?.handle(ctx)
    progress.finalizing(ctx.output)

    for (const outputImg of ctx.output) {
      outputImg.type = currentUploader
    }
    return ctx
  }

  /** Runs final hooks, removes image payloads, emits completion, and logs uploaded URLs. */
  private async afterUpload(ctx: IPicGo): Promise<IPicGo> {
    ctx.emit(IBuildInEvent.AFTER_UPLOAD, ctx)
    await this.handlePlugins(ctx.helper.afterUploadPlugins, ctx)
    let msg = ''
    const length = ctx.output.length
    const isEncodeOutputURL = ctx.getConfig<Undefinable<boolean>>('settings.encodeOutputURL') === true
    for (let i = 0; i < length; i++) {
      if (typeof ctx.output[i].imgUrl !== 'undefined') {
        msg += isEncodeOutputURL ? handleUrlEncode(ctx.output[i].imgUrl!) : ctx.output[i].imgUrl!
        if (i !== length - 1) {
          msg += '\n'
        }
      }
      delete ctx.output[i].base64Image
      delete ctx.output[i].buffer
    }
    ctx.emit(IBuildInEvent.FINISHED, ctx)
    ctx.log.success(`\n${msg}`)
    return ctx
  }

  // Plugin handling
  /**
   * Runs a lifecycle stage's hooks concurrently and waits for every hook before rethrowing the first
   * failure.
   */
  private async handlePlugins(lifeCyclePlugins: ILifecyclePlugins, ctx: IPicGo): Promise<IPicGo> {
    const plugins = lifeCyclePlugins.getList()
    const pluginNames = lifeCyclePlugins.getIdList()
    const lifeCycleName = lifeCyclePlugins.getName()

    const results = await Promise.allSettled(
      plugins.map(async (plugin: IPlugin, index: number) => {
        try {
          ctx.log.info(`${lifeCycleName}: ${pluginNames[index]} running`)
          await plugin.handle(ctx)
        } catch (e) {
          ctx.log.error(`${lifeCycleName}: ${pluginNames[index]} error`)
          throw e
        }
      }),
    )
    // All hooks must stop using processed files before the upload can clean them up.
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
    return ctx
  }
}

export default Lifecycle
