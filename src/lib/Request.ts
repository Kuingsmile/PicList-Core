import https from 'node:https'
import { URL } from 'node:url'
import { types } from 'node:util'

import type { AxiosProxyConfig, AxiosRequestConfig, AxiosResponse, RawAxiosHeaders } from 'axios'
import axios from 'axios'
import FormData from 'form-data'
import { httpsOverHttp, httpsOverHttps } from 'tunnel'

import type { IFullResponse, IOldReqOptions, IPicGo, IRequest, IRequestConfig, IResponse, Undefinable } from '../types'

/** Default compatibility agent restricted to TLS 1.2 with certificate verification disabled. */
const httpsAgent = new https.Agent({
  maxVersion: 'TLSv1.2',
  minVersion: 'TLSv1.2',
  rejectUnauthorized: false,
})

/** Converts proxy URLs to Axios options without reinterpreting existing Axios proxy objects. */
function normalizeProxy(proxy: string | URL | AxiosProxyConfig | false | undefined): AxiosProxyConfig | false {
  if (!proxy) return false
  if (typeof proxy !== 'string' && !(proxy instanceof URL)) return proxy

  try {
    const proxyUrl = typeof proxy === 'string' ? new URL(proxy) : proxy
    const result: AxiosProxyConfig = {
      host: proxyUrl.hostname.replace(/^\[|\]$/g, ''),
      port: Number(proxyUrl.port || (proxyUrl.protocol === 'https:' ? 443 : 80)),
      protocol: proxyUrl.protocol,
    }
    if (proxyUrl.username || proxyUrl.password) {
      result.auth = {
        username: decodeURIComponent(proxyUrl.username),
        password: decodeURIComponent(proxyUrl.password),
      }
    }
    return result
  } catch {
    return false
  }
}

// thanks for https://github.dev/request/request/blob/master/index.js
/** Appends a multipart value, unpacking legacy value/options descriptors when supplied. */
function appendFormData(form: FormData, key: string, data: any): void {
  if (data === undefined || data === null) return
  if (Array.isArray(data)) {
    for (const value of data) appendFormData(form, key, value)
  } else if (typeof data === 'object' && 'value' in data && 'options' in data) {
    if (data.value !== undefined && data.value !== null) form.append(key, data.value, data.options)
  } else {
    form.append(key, typeof data === 'boolean' ? String(data) : data)
  }
}

function isBinaryResponseType(responseType: AxiosRequestConfig['responseType']): boolean {
  return responseType === 'arraybuffer' || responseType === 'stream' || responseType === 'blob'
}

/** Preserve binary bodies, including those supplied by a custom adapter or response transform. */
function legacyResponseBody({ data, config }: AxiosResponse) {
  if (
    typeof data === 'string' ||
    isBinaryResponseType(config?.responseType) ||
    types.isAnyArrayBuffer(data) ||
    ArrayBuffer.isView(data) ||
    data instanceof Blob ||
    typeof data?.pipe === 'function' ||
    data instanceof ReadableStream
  ) {
    return data
  }
  return JSON.stringify(data)
}

/**
 * Converts legacy request options into Axios options.
 */
function requestInterceptor(
  options: IOldReqOptions | AxiosRequestConfig,
  defaultProxy: AxiosRequestConfig['proxy'],
): AxiosRequestConfig & {
  __isOldOptions?: boolean
} {
  let __isOldOptions = false
  const proxy = normalizeProxy(options.proxy === undefined ? defaultProxy : options.proxy)
  const opt: AxiosRequestConfig<any> & {
    baseUrl?: string
    __isOldOptions?: boolean
  } = {
    ...options,
    proxy,
    url: (options.url as string) || '',
    headers: axios.AxiosHeaders.from(options.headers as RawAxiosHeaders | undefined).toJSON(),
  }
  if ('baseUrl' in opt) {
    opt.baseURL ??= opt.baseUrl
    __isOldOptions = opt.baseUrl !== undefined
    delete opt.baseUrl
  }
  if ('json' in options && typeof options.json === 'boolean') {
    __isOldOptions = true
    if (!options.json && !isBinaryResponseType(opt.responseType)) opt.responseType = 'text'
  }
  if ('formData' in options) {
    const form = new FormData()
    for (const key in options.formData) {
      const data = options.formData[key]
      appendFormData(form, key, data)
    }
    opt.data = form
    opt.headers = Object.assign(opt.headers || {}, form.getHeaders())
    __isOldOptions = true
    // @ts-expect-error this is old option
    delete opt.formData
  }
  if ('body' in options) {
    opt.data = options.body
    __isOldOptions = true
    // @ts-expect-error this is old options
    delete opt.body
  }
  if ('qs' in options) {
    opt.params = options.qs
    __isOldOptions = true
  }
  opt.__isOldOptions = __isOldOptions
  return opt
}

/** Adds request-compatible statusCode and body aliases to an Axios response. */
function responseInterceptor(response: AxiosResponse): IFullResponse {
  return {
    ...response,
    statusCode: response.status,
    body: response.data,
  }
}

/** Rejects with normalized request metadata and a legacy-compatible response body. */
function responseErrorHandler(error: any) {
  const errorObj = {
    method: error?.config?.method?.toUpperCase() || '',
    url: error?.config?.url || '',
    statusCode: error?.response?.status || 0,
    message: error?.message || '',
    stack: error?.stack || {},
    response: {
      status: error?.response?.status || 0,
      statusCode: error?.response?.status || 0,
      body: error?.response?.data || '',
    },
  }
  return Promise.reject(errorObj)
}

/** HTTP adapter that preserves legacy request options while using Axios and live proxy settings. */
export class Request implements IRequest {
  private readonly ctx: IPicGo
  /** Mutable Axios defaults applied to each request before call-specific options are merged. */
  options: AxiosRequestConfig<any> = {}
  /** Retains the client so requests can resolve its active configuration snapshot. */
  constructor(ctx: IPicGo) {
    this.ctx = ctx
  }

  /**
   * Resolves the proxy from the active upload snapshot or client defaults for each request, disabling
   * proxying for an absent or invalid URL.
   */
  private handleProxy(): AxiosRequestConfig['proxy'] | false {
    return normalizeProxy(this.ctx.getConfig<Undefinable<string>>('picBed.proxy'))
  }

  // #64 dynamic get proxy value
  /**
   * Executes a request using current proxy settings and legacy-option compatibility.
   *
   * @param options - Axios or legacy request options; resolveWithFullResponse selects response
   * metadata.
   * @returns The response body or full response according to the supplied options.
   * @remarks
   * A proxy URL leaves Axios response decoding in effect. Legacy options preserve binary bodies
   * and streams. An explicit json: false preserves the original text for text responses.
   * Failures reject with normalized request metadata.
   */
  request<
    T,
    U extends (IRequestConfig<U> extends IOldReqOptions
      ? IOldReqOptions
      : IRequestConfig<U> extends AxiosRequestConfig
        ? AxiosRequestConfig
        : never),
  >(options: U): Promise<IResponse<T, U>> {
    const opt = requestInterceptor(options, this.handleProxy())
    // Resolve proxy overrides before Axios can merge credentials from different proxy servers.
    const instance = axios.create({
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      httpsAgent,
      ...this.options,
      proxy: opt.proxy,
    })
    instance.interceptors.response.use(responseInterceptor, responseErrorHandler)

    instance.interceptors.request.use(function (obj) {
      const { proxy, baseURL, url, allowAbsoluteUrls } = obj
      // Only the target protocol matters here. Leave query serialization to dispatch.
      if (
        proxy &&
        URL.parse(instance.getUri({ baseURL, url, allowAbsoluteUrls, params: null }))?.protocol === 'https:'
      ) {
        const createTunnel = proxy.protocol === 'https' || proxy.protocol === 'https:' ? httpsOverHttps : httpsOverHttp
        obj.proxy = false
        obj.httpsAgent = createTunnel({
          proxy: {
            host: proxy.host,
            port: proxy.port,
            ...(proxy.auth ? { proxyAuth: `${proxy.auth.username}:${proxy.auth.password}` } : {}),
          },
        })
      }
      // handle Content-Type
      let contentType = ''
      if (obj?.headers?.contentType) {
        contentType = obj.headers.contentType as string
        delete obj.headers.contentType
      } else if (obj?.headers?.ContentType) {
        contentType = obj.headers.ContentType as string
        delete obj.headers.ContentType
      } else if (obj?.headers?.['content-type']) {
        contentType = obj.headers['content-type'] as string
        delete obj.headers['content-type']
      }
      if (contentType !== '' && obj.headers) {
        obj.headers['Content-Type'] = contentType
      }
      return obj
    })
    if ('resolveWithFullResponse' in options && options.resolveWithFullResponse) {
      return instance.request<T, IFullResponse<T, U>>(opt) as Promise<IResponse<T, U>>
    } else {
      return instance.request(opt).then(res => {
        if (opt.__isOldOptions && (!('json' in options) || options.json !== true)) {
          return legacyResponseBody(res)
        }
        return res.data
      }) as Promise<IResponse<T, U>>
    }
  }
}

export default Request
