// https://github.com/hellodk34/picgo-plugin-lankong
// LICENSE: MIT
import https from 'node:https'

import { ILskyConfig, IPicGo, IPluginConfig } from '../../types'
import { IBuildInEvent } from '../../utils/enum'
import { completeUploadFile, createUploadProgressCallback } from '../../utils/uploadProgress'
import { getAndCheckConfig, getImageBuffer } from './helper'
import { buildInUploaderNames } from './utils'

export interface IMGTYPE {
  imgUrl?: string
  type?: string
  key?: string
  id?: string
}

export interface IV2FORMDATA {
  file: {
    value: Buffer
    options: {
      filename: string
    }
  }
  ssl: string
  strategy_id?: string
  album_id?: string
  permission?: number
}

interface LskyUploadResponse {
  status?: boolean
  code?: number
  message?: string
  msg?: string
  data?: { url?: string; links?: { url?: string }; key?: string }
}

function readLskyResponse(raw: unknown): LskyUploadResponse | undefined {
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      return
    }
  }
  if (raw && typeof raw === 'object') return raw as LskyUploadResponse
}

function getLskyMessage(body?: LskyUploadResponse): string | undefined {
  return [body?.message, body?.msg].find(message => typeof message === 'string' && message.trim())
}

function normalizePermission(permission: unknown): 0 | 1 | undefined {
  const value = permission && typeof permission === 'object' && 'value' in permission ? permission.value : permission
  if (value === 0 || value === '0') return 0
  if (value === 1 || value === '1') return 1
}

const permissionDefault = (value: unknown) => normalizePermission(value) ?? 0

/** Builds version-specific Lsky multipart fields and authorization, omitting unset V2 options. */
const postOptions = (options: ILskyConfig, fileName: string | undefined, image: Buffer): any => {
  let host = options.host
  host = host.replace(/\/$/, '')
  const isV2 = options.version === 'V2'
  const token = options.token

  const v1Headers = {
    'Content-Type': 'multipart/form-data',
    'User-Agent': 'PicList',
    Connection: 'keep-alive',
    token: token || undefined,
  }
  const v1FormData = {
    image: {
      value: image,
      options: {
        filename: fileName!,
      },
    },
    ssl: 'true',
  }

  const v2Headers = {
    'Content-Type': 'multipart/form-data',
    'User-Agent': 'PicList',
    Connection: 'keep-alive',
    Accept: 'application/json',
    Authorization: token || undefined,
  }
  const strategyId = options.strategyId
  const albumId = options.albumId
  const permission = normalizePermission(options.permission)
  const v2FormData: IV2FORMDATA = {
    file: {
      value: image,
      options: {
        filename: fileName!,
      },
    },
    ssl: 'true',
    strategy_id: strategyId,
    album_id: albumId,
  }
  if (!strategyId) {
    delete v2FormData.strategy_id
  }
  if (!albumId) {
    delete v2FormData.album_id
  }
  if (permission !== undefined) {
    v2FormData.permission = permission
  }

  const requestAgent = new https.Agent({
    rejectUnauthorized: false,
  })
  return {
    method: 'POST',
    url: isV2 ? `${host}/api/v1/upload` : `${host}/api/upload`,
    agent: requestAgent,
    headers: isV2 ? v2Headers : v1Headers,
    formData: isV2 ? v2FormData : v1FormData,
  }
}

/**
 * Uploads images through the configured Lsky API version and extracts its version-specific URL and
 * key.
 */
const handle = async (ctx: IPicGo): Promise<IPicGo> => {
  try {
    const lskyOptions = getAndCheckConfig<ILskyConfig>(ctx, 'picBed.lskyplist', ['host', 'version'])
    const isV2 = lskyOptions.version === 'V2'
    for (const img of ctx.output) {
      if (!img.fileName) continue
      const imageBuffer = getImageBuffer(img)
      if (!imageBuffer) continue

      const response = await ctx.request({
        ...postOptions(lskyOptions, img.fileName, imageBuffer),
        onUploadProgress: createUploadProgressCallback(ctx, img),
      })
      const body = readLskyResponse(response)
      const success = isV2 ? body?.status === true : body?.code === 200
      if (!success) throw new Error(getLskyMessage(body) || ctx.i18n.t('UPLOAD_FAILED'))
      const data = body?.data
      const imgUrl = isV2 ? data?.links?.url : data?.url
      if (typeof imgUrl !== 'string' || !imgUrl.trim()) throw new Error('Lsky did not return an uploaded image URL')

      delete img.base64Image
      delete img.buffer
      img.imgUrl = imgUrl
      if (isV2) img.hash = data?.key
      completeUploadFile(ctx, img)
    }
    return ctx
  } catch (err: any) {
    const title = ctx.i18n.t('UPLOAD_FAILED')
    const reason = getLskyMessage(readLskyResponse(err?.response?.body)) || err?.message || title
    ctx.emit(IBuildInEvent.NOTIFICATION, { title, body: reason })
    throw err
  }
}

/** Builds the Lsky configuration form using saved values and localized field labels. */
const config = (ctx: IPicGo): IPluginConfig[] => {
  const userConfig = ctx.getConfig<ILskyConfig>('picBed.lskyplist') || {}
  const config: IPluginConfig[] = [
    {
      name: 'version',
      type: 'list',
      default: userConfig.version || 'V1',
      get prefix() {
        return ctx.i18n.t('PICBED_LSKY_VERSION')
      },
      get alias() {
        return ctx.i18n.t('PICBED_LSKY_VERSION')
      },
      get message() {
        return ctx.i18n.t('PICBED_LSKY_MESSAGE_VERSION')
      },
      choices: ['V1', 'V2'],
      required: true,
    },
    {
      name: 'host',
      type: 'input',
      get prefix() {
        return ctx.i18n.t('PICBED_LSKY_HOST')
      },
      get alias() {
        return ctx.i18n.t('PICBED_LSKY_HOST')
      },
      get message() {
        return ctx.i18n.t('PICBED_LSKY_MESSAGE_HOST')
      },
      default: userConfig.host || '',
      required: true,
    },
    {
      name: 'token',
      type: 'input',
      get prefix() {
        return ctx.i18n.t('PICBED_LSKY_TOKEN')
      },
      get alias() {
        return ctx.i18n.t('PICBED_LSKY_TOKEN')
      },
      get message() {
        return ctx.i18n.t('PICBED_LSKY_MESSAGE_TOKEN')
      },
      default: userConfig.token,
      required: false,
    },
    {
      name: 'strategyId',
      type: 'input',
      default: userConfig.strategyId,
      required: false,
      get prefix() {
        return ctx.i18n.t('PICBED_LSKY_STRATEGY_ID')
      },
      get alias() {
        return ctx.i18n.t('PICBED_LSKY_STRATEGY_ID')
      },
      get message() {
        return ctx.i18n.t('PICBED_LSKY_MESSAGE_STRATEGY_ID')
      },
    },
    {
      name: 'albumId',
      type: 'input',
      default: userConfig.albumId,
      required: false,
      get prefix() {
        return ctx.i18n.t('PICBED_LSKY_ALBUM_ID')
      },
      get alias() {
        return ctx.i18n.t('PICBED_LSKY_ALBUM_ID')
      },
      get message() {
        return ctx.i18n.t('PICBED_LSKY_MESSAGE_ALBUM_ID')
      },
    },
    {
      name: 'permission',
      type: 'list',
      default: permissionDefault(userConfig.permission),
      normalizeDefault: permissionDefault,
      choices: [
        {
          name: 'private(default)',
          value: 0,
        },
        {
          name: 'public',
          value: 1,
        },
      ],
      required: false,
      get prefix() {
        return ctx.i18n.t('PICBED_LSKY_PERMISSION')
      },
      get alias() {
        return ctx.i18n.t('PICBED_LSKY_PERMISSION')
      },
      get message() {
        return ctx.i18n.t('PICBED_LSKY_MESSAGE_PERMISSION')
      },
    },
  ]
  return config
}

/** Registers the built-in Lsky uploader and its configuration form on the client. */
export default function register(ctx: IPicGo): void {
  ctx.helper.uploader.register(buildInUploaderNames.lskyplist, {
    get name() {
      return ctx.i18n.t('PICBED_LSKY_PLIST')
    },
    handle,
    config,
  })
}
