import crypto from 'node:crypto'

import mime from 'mime'

import { IOldReqOptionsWithFullResponse, IPicGo, IPluginConfig, ITcyunConfig } from '../../types'
import { safeParse } from '../../utils/common/config'
import { IBuildInEvent } from '../../utils/enum'
import { completeUploadFile, createUploadProgressCallback } from '../../utils/uploadProgress'
import { getAndCheckConfig, getImageBuffer } from './helper'
import { buildInUploaderNames, createField, encodePath, formatPathHelper } from './utils'

export interface ISignature {
  signature: string
  appId: string
  bucket: string
  signTime: string
}

/** Generates version-specific COS authorization, including its signing time window. */
const generateSignature = (options: ITcyunConfig, fileName: string): ISignature => {
  const { secretId, secretKey, appId, bucket, version, area, endpoint, path } = options
  const isV4 = !version || version === 'v4'

  let signature: string
  let signTime = ''

  if (isV4) {
    const random = Math.floor(Math.random() * 10000000000)
    const current = Math.floor(Date.now() / 1000) - 1
    const expired = current + 3600
    const multiSignature = `a=${appId}&b=${bucket}&k=${secretId}&e=${expired}&t=${current}&r=${random}&f=`

    const signHexKey = crypto.createHmac('sha1', secretKey).update(multiSignature).digest()
    const tempString = Buffer.concat([signHexKey, Buffer.from(multiSignature)])
    signature = Buffer.from(tempString).toString('base64')
  } else {
    const today = Math.floor(Date.now() / 1000)
    signTime = `${today};${today + 86400}`
    const signKey = crypto.createHmac('sha1', secretKey).update(signTime).digest('hex')
    const defaultEndpoint = `cos.${area}.myqcloud.com`
    const httpString = `put\n/${path}${fileName}\n\nhost=${bucket}.${endpoint || defaultEndpoint}\n`
    const sha1edHttpString = crypto.createHash('sha1').update(httpString).digest('hex')
    const stringToSign = `sha1\n${signTime}\n${sha1edHttpString}\n`
    signature = crypto.createHmac('sha1', signKey).update(stringToSign).digest('hex')
  }

  return { signature, appId, bucket, signTime }
}

/** Builds either a legacy multipart COS upload or a signed PUT request for the newer API. */
const postOptions = (
  options: ITcyunConfig,
  fileName: string,
  signature: ISignature,
  image: Buffer,
  version: string,
): IOldReqOptionsWithFullResponse => {
  const { area, path, bucket, endpoint, secretId } = options
  const isV4 = !options.version || options.version === 'v4'
  const userAgent = `PicGo;${version};null;null`

  if (isV4) {
    return {
      method: 'POST',
      url: `http://${area}.file.myqcloud.com/files/v2/${signature.appId}/${signature.bucket}/${encodeURI(path)}${fileName}`,
      headers: {
        Host: `${area}.file.myqcloud.com`,
        Authorization: signature.signature,
        contentType: 'multipart/form-data',
        'User-Agent': userAgent,
      },
      formData: { op: 'upload', filecontent: image },
      resolveWithFullResponse: true,
    }
  }

  const defaultEndpoint = `cos.${area}.myqcloud.com`
  const host = `${bucket}.${endpoint || defaultEndpoint}`
  return {
    method: 'PUT',
    url: `http://${host}/${encodePath(`${path}${fileName}`)}`,
    headers: {
      Host: host,
      Authorization: `q-sign-algorithm=sha1&q-ak=${secretId}&q-sign-time=${signature.signTime}&q-key-time=${signature.signTime}&q-header-list=host&q-url-param-list=&q-signature=${signature.signature}`,
      contentType: mime.getType(fileName) || 'application/octet-stream',
      'User-Agent': userAgent,
    },
    body: image,
    resolveWithFullResponse: true,
  }
}

/** Reads the provider's error code and message from v4 JSON, v5 XML, or plain text. */
function getCosErrorReason(ctx: IPicGo, body: unknown): string | undefined {
  if (typeof body === 'string') {
    const text = body.trim()
    if (text.startsWith('{')) {
      body = safeParse(text)
    } else if (text.startsWith('<')) {
      body = {
        code: /<Code>([^<]+)<\/Code>/.exec(text)?.[1],
        message: /<Message>([^<]+)<\/Message>/.exec(text)?.[1],
      }
    } else {
      return text || undefined
    }
  }
  if (!body || typeof body !== 'object') return
  const { code, message, msg } = body as { code?: unknown; message?: unknown; msg?: unknown }
  const reason = [message, msg].find((value): value is string => typeof value === 'string' && !!value.trim())?.trim()
  if (typeof code === 'number' || (typeof code === 'string' && code.trim())) {
    return reason ? `${code}: ${reason}` : ctx.i18n.t('UPLOAD_FAILED_REASON', { code: String(code) })
  }
  return reason
}

/**
 * Uploads through the selected COS API version and constructs download URLs with optional image
 * processing.
 */
const handle = async (ctx: IPicGo): Promise<IPicGo | boolean> => {
  try {
    const tcYunOptions = getAndCheckConfig<ITcyunConfig>(ctx, 'picBed.tcyun', [])
    const customUrl = (tcYunOptions.customUrl || '').replace(/\/$/, '')
    const path = formatPathHelper({ path: tcYunOptions.path })
    const webPath = formatPathHelper({ path: tcYunOptions.webPath })
    tcYunOptions.path = path
    const useV4 = !tcYunOptions.version || tcYunOptions.version === 'v4'

    for (const img of ctx.output) {
      if (!img.fileName) continue
      const imageBuffer = getImageBuffer(img)
      if (!imageBuffer) continue

      const signature = generateSignature(tcYunOptions, img.fileName)
      const options = postOptions(tcYunOptions, img.fileName, signature, imageBuffer, ctx.GUI_VERSION || ctx.VERSION)
      const res = await ctx.request({ ...options, onUploadProgress: createUploadProgressCallback(ctx, img) })
      if (res.statusCode >= 400) {
        throw new Error(getCosErrorReason(ctx, res.body) || `HTTP ${res.statusCode}`)
      }
      const body = useV4 && typeof res.body === 'string' ? JSON.parse(res.body) : res.body
      const optionUrl = tcYunOptions.options || ''
      const slim = !!tcYunOptions.slim
      delete img.base64Image
      delete img.buffer
      if (useV4 && body?.message === 'SUCCESS') {
        img.imgUrl = customUrl
          ? `${customUrl}/${encodePath(`${webPath || path}${img.fileName}`)}${optionUrl}`
          : `${body.data.source_url}${optionUrl}`
      } else if (!useV4 && res.statusCode === 200) {
        if (customUrl) {
          img.imgUrl = `${customUrl}/${encodePath(`${webPath || path}${img.fileName}`)}${optionUrl}`
        } else {
          const endpoint = tcYunOptions.endpoint || `cos.${tcYunOptions.area}.myqcloud.com`
          img.imgUrl = `https://${tcYunOptions.bucket}.${endpoint}/${encodePath(`${path}${img.fileName}`)}${optionUrl}`
        }
      } else {
        throw new Error(getCosErrorReason(ctx, body) || ctx.i18n.t('CHECK_SETTINGS_AND_NETWORK'))
      }

      if (slim) {
        img.imgUrl += optionUrl ? '&imageSlim' : '?imageSlim'
      }

      if (img.imgUrl) completeUploadFile(ctx, img)
    }
    return ctx
  } catch (err: any) {
    const status = err?.response?.statusCode || err?.statusCode
    const reason =
      getCosErrorReason(ctx, err?.response?.body) ||
      (typeof err?.message === 'string' && err.message.trim()) ||
      (status && `HTTP ${status}`)
    ctx.emit(IBuildInEvent.NOTIFICATION, {
      title: ctx.i18n.t('UPLOAD_FAILED'),
      body: reason || ctx.i18n.t('CHECK_SETTINGS_AND_NETWORK'),
      text: 'https://cloud.tencent.com/document/product/436/8432',
    })
    throw err
  }
}

/** Builds the Tencent COS configuration form using saved values and localized field labels. */
const config = (ctx: IPicGo): IPluginConfig[] => {
  const userConfig = ctx.getConfig<ITcyunConfig>('picBed.tcyun') || {}

  return [
    createField(ctx, 'TENCENTCLOUD', 'version', 'list', userConfig.version ?? 'v5', false, undefined, {
      choices: ['v4', 'v5'],
    }),
    createField(ctx, 'TENCENTCLOUD', 'secretId', 'input', userConfig.secretId || '', true),
    createField(ctx, 'TENCENTCLOUD', 'secretKey', 'input', userConfig.secretKey || '', true),
    createField(ctx, 'TENCENTCLOUD', 'bucket', 'input', userConfig.bucket || '', true),
    createField(ctx, 'TENCENTCLOUD', 'appId', 'input', userConfig.appId || '', true, undefined, {
      get message() {
        return ctx.i18n.t('PICBED_TENCENTCLOUD_MESSAGE_APPID')
      },
    }),
    createField(ctx, 'TENCENTCLOUD', 'area', 'input', userConfig.area || '', true, undefined, {
      get message() {
        return ctx.i18n.t('PICBED_TENCENTCLOUD_MESSAGE_AREA')
      },
    }),
    createField(ctx, 'TENCENTCLOUD', 'endpoint', 'input', userConfig.endpoint || '', false, undefined, {
      get message() {
        return ctx.i18n.t('PICBED_TENCENTCLOUD_MESSAGE_ENDPOINT')
      },
    }),
    createField(ctx, 'TENCENTCLOUD', 'path', 'input', userConfig.path || '', false, undefined, {
      get message() {
        return ctx.i18n.t('PICBED_TENCENTCLOUD_MESSAGE_PATH')
      },
    }),
    createField(ctx, 'TENCENTCLOUD', 'webPath', 'input', userConfig.webPath || '', false, undefined, {
      get message() {
        return ctx.i18n.t('PICBED_TENCENTCLOUD_MESSAGE_WEBPATH')
      },
    }),
    createField(ctx, 'TENCENTCLOUD', 'customUrl', 'input', userConfig.customUrl || '', false, undefined, {
      get message() {
        return ctx.i18n.t('PICBED_TENCENTCLOUD_MESSAGE_CUSTOMURL')
      },
    }),
    createField(ctx, 'TENCENTCLOUD', 'options', 'input', userConfig.options || '', false, undefined, {
      get message() {
        return ctx.i18n.t('PICBED_TENCENTCLOUD_MESSAGE_OPTIONS')
      },
    }),
    createField(ctx, 'TENCENTCLOUD', 'slim', 'confirm', !!userConfig.slim, false, undefined, {
      get confirmText() {
        return ctx.i18n.t('PICBED_TENCENTCLOUD_SLIM_CONFIRM')
      },
      get cancelText() {
        return ctx.i18n.t('PICBED_TENCENTCLOUD_SLIM_CANCEL')
      },
      get tips() {
        return ctx.i18n.t('PICBED_TENCENTCLOUD_SLIM_TIP')
      },
    }),
  ]
}

/** Registers the built-in Tencent COS uploader and its configuration form on the client. */
export default function register(ctx: IPicGo): void {
  ctx.helper.uploader.register(buildInUploaderNames.tcyun, {
    get name() {
      return ctx.i18n.t('PICBED_TENCENTCLOUD')
    },
    handle,
    config,
  })
}
