import mime from 'mime'
import qiniu from 'qiniu'

import { ILocalesKey } from '../../i18n/zh-CN'
import { IOldReqOptions, IPicGo, IPluginConfig, IQiniuConfig } from '../../types'
import { IBuildInEvent } from '../../utils/enum'
import { completeUploadFile, createUploadProgressCallback } from '../../utils/uploadProgress'
import { getAndCheckConfig } from './helper'
import { buildInUploaderNames, createField, encodePath, formatPathHelper } from './utils'

/** Creates a lazy message getter so configuration help follows the current language. */
const messageGetter = (ctx: IPicGo, key: Extract<ILocalesKey, `PICBED_QINIU_MESSAGE_${string}`>) => ({
  get message() {
    return ctx.i18n.t(key)
  },
})

/** Builds a region-specific base64 upload request with a URL-safe encoded object key. */
function postOptions(options: IQiniuConfig, fileName: string, token: string, imgBase64: string): IOldReqOptions {
  const area = selectArea(options.area)
  const path = formatPathHelper({ path: options.path })
  const base64FileName = Buffer.from(path + fileName, 'utf-8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
  return {
    method: 'POST',
    url: `http://upload${area}.qiniup.com/putb64/-1/key/${base64FileName}`,
    headers: {
      Authorization: `UpToken ${token}`,
      'Content-Type': mime.getType(fileName) || 'application/octet-stream',
    },
    body: imgBase64,
  }
}

/** Converts a region code into the upload-host suffix, omitting the default z0 region. */
function selectArea(area: string): string {
  return area === 'z0' ? '' : '-' + area
}

/** Creates a bucket-scoped Qiniu upload token using the configured access credentials. */
function getToken(qiniuOptions: IQiniuConfig): string {
  const accessKey = qiniuOptions.accessKey
  const secretKey = qiniuOptions.secretKey
  const mac = new qiniu.auth.digest.Mac(accessKey, secretKey)
  const options = {
    scope: qiniuOptions.bucket,
  }
  const putPolicy = new qiniu.rs.PutPolicy(options)
  return putPolicy.uploadToken(mac)
}

/** Uploads base64 image records to Qiniu and constructs public URLs from returned object keys. */
const handle = async (ctx: IPicGo): Promise<IPicGo> => {
  const qiniuOptions = getAndCheckConfig<IQiniuConfig>(ctx, 'picBed.qiniu', [
    'accessKey',
    'secretKey',
    'bucket',
    'url',
    'area',
  ])
  const baseUrl = qiniuOptions.url.replace(/\/+$/, '')
  try {
    for (const img of ctx.output) {
      const fileName = img.fileName?.replace(/^\/+/, '')
      if (!fileName) continue
      const base64Image = img.base64Image || (img.buffer ? Buffer.from(img.buffer).toString('base64') : null)
      if (!base64Image) continue
      const options = postOptions(qiniuOptions, fileName, getToken(qiniuOptions), base64Image)
      const res = await ctx.request({ ...options, onUploadProgress: createUploadProgressCallback(ctx, img) })
      const body = JSON.parse(res)
      const key = typeof body?.key === 'string' ? body.key.replace(/^\/+/, '') : ''
      if (!key) {
        ctx.log.error('qiniu error', body)
        throw new Error(body?.error || body?.msg || 'Upload failed')
      }

      const encodedKey = key.split('/').map(encodePath).join('/')
      img.imgUrl = `${baseUrl}/${encodedKey}${qiniuOptions.options || ''}`
      delete img.base64Image
      delete img.buffer
      completeUploadFile(ctx, img)
    }
    return ctx
  } catch (err: any) {
    const error = err?.response?.body?.error
    ctx.emit(IBuildInEvent.NOTIFICATION, {
      title: ctx.i18n.t('UPLOAD_FAILED'),
      body: (typeof error === 'string' && error) || err?.message || ctx.i18n.t('CHECK_SETTINGS_AND_NETWORK'),
    })
    throw err
  }
}

/** Builds the Qiniu configuration form using saved values and localized field labels. */
const config = (ctx: IPicGo): IPluginConfig[] => {
  const userConfig = ctx.getConfig<IQiniuConfig>('picBed.qiniu') || {}
  const config: IPluginConfig[] = [
    createField(ctx, 'qiniu', 'accessKey', 'input', userConfig.accessKey || '', true),
    createField(ctx, 'qiniu', 'secretKey', 'input', userConfig.secretKey || '', true),
    createField(ctx, 'qiniu', 'bucket', 'input', userConfig.bucket || '', true),
    createField(
      ctx,
      'qiniu',
      'url',
      'input',
      userConfig.url || '',
      true,
      undefined,
      messageGetter(ctx, 'PICBED_QINIU_MESSAGE_URL'),
    ),
    createField(
      ctx,
      'qiniu',
      'area',
      'input',
      userConfig.area || '',
      true,
      undefined,
      messageGetter(ctx, 'PICBED_QINIU_MESSAGE_AREA'),
    ),
    createField(
      ctx,
      'qiniu',
      'options',
      'input',
      userConfig.options || '',
      false,
      undefined,
      messageGetter(ctx, 'PICBED_QINIU_MESSAGE_OPTIONS'),
    ),
    createField(
      ctx,
      'qiniu',
      'path',
      'input',
      userConfig.path || '',
      false,
      undefined,
      messageGetter(ctx, 'PICBED_QINIU_MESSAGE_PATH'),
    ),
  ]
  return config
}

/** Registers the built-in Qiniu uploader and its configuration form on the client. */
export default function register(ctx: IPicGo): void {
  ctx.helper.uploader.register(buildInUploaderNames.qiniu, {
    get name() {
      return ctx.i18n.t('PICBED_QINIU')
    },
    handle,
    config,
  })
}
