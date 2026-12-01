import type { ObjectCannedACL, S3Client } from '@aws-sdk/client-s3'

import { IAwsS3PListUserConfig, IPicGo, IPluginConfig } from '../../types'
import { IBuildInEvent } from '../../utils/enum'
import { completeUploadFile, createUploadProgressCallback } from '../../utils/uploadProgress'
import uploader from './s3/uploader'
import { buildInUploaderNames, formatPathHelper } from './utils'

/** Normalizes legacy string or boolean flags controlling bucket prefixes in custom URLs. */
function formatDisableBucketPrefixToURL(disableBucketPrefixToURL: string | boolean | undefined): boolean {
  if (typeof disableBucketPrefixToURL === 'string') {
    return disableBucketPrefixToURL.toLowerCase() === 'true'
  }
  return Boolean(disableBucketPrefixToURL)
}

/**
 * Uploads image records through the S3 adapter and applies custom URL prefixes and bucket-path
 * settings.
 */
const handle = async (ctx: IPicGo): Promise<IPicGo> => {
  const awsS3Options: IAwsS3PListUserConfig = ctx.getConfig('picBed.aws-s3-plist')
  if (!awsS3Options) throw new Error("Can't find aws s3 uploader config")
  let client: S3Client | undefined
  try {
    const disableBucketPrefixToURL = formatDisableBucketPrefixToURL(awsS3Options.disableBucketPrefixToURL)
    let urlPrefix = awsS3Options.urlPrefix
    if (urlPrefix) {
      urlPrefix = urlPrefix.replace(/\/?$/, '')
      if (awsS3Options.pathStyleAccess && !disableBucketPrefixToURL) {
        urlPrefix += '/' + awsS3Options.bucketName
      }
    }
    awsS3Options.uploadPath = formatPathHelper({ path: awsS3Options.uploadPath })
    client = uploader.createS3Client(awsS3Options)
    for (const img of ctx.output) {
      if (!img.fileName) continue
      const task = await uploader.createUploadTask({
        client,
        bucketName: awsS3Options.bucketName,
        path: `${awsS3Options.uploadPath}${img.fileName}`,
        item: img,
        acl: awsS3Options.acl as ObjectCannedACL | 'auto' | undefined,
        urlPrefix,
        options: awsS3Options.options || '',
        onProgress: createUploadProgressCallback(ctx, img),
      })
      img.imgUrl = task.imgURL
      img.url = task.url
      img.s3Object = { bucket: task.bucket, key: task.key }
      delete img.buffer
      delete img.base64Image

      if (img.imgUrl) completeUploadFile(ctx, img)
    }
    return ctx
  } catch (err: any) {
    ctx.emit(IBuildInEvent.NOTIFICATION, {
      title: ctx.i18n.t('UPLOAD_FAILED'),
      body: ctx.i18n.t('CHECK_SETTINGS_AND_NETWORK'),
      text: '',
    })
    throw err
  } finally {
    client?.destroy()
  }
}

/** Builds the S3-compatible storage configuration form using saved values and localized field labels. */
const config = (ctx: IPicGo): IPluginConfig[] => {
  const defaultConfig: IAwsS3PListUserConfig = {
    accessKeyID: '',
    secretAccessKey: '',
    bucketName: '',
    uploadPath: '',
    pathStyleAccess: false,
    rejectUnauthorized: false,
    acl: 'auto',
  }
  let userConfig = ctx.getConfig<IAwsS3PListUserConfig>('picBed.aws-s3-plist') || {}
  userConfig = { ...defaultConfig, ...userConfig }
  const config: IPluginConfig[] = [
    {
      name: 'accessKeyID',
      type: 'input',
      default: userConfig.accessKeyID,
      required: true,
      get prefix() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_ACCESSKEYID')
      },
      get alias() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_ACCESSKEYID')
      },
      get message() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_MESSAGE_ACCESSKEYID')
      },
    },
    {
      name: 'secretAccessKey',
      type: 'input',
      default: userConfig.secretAccessKey,
      required: true,
      get prefix() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_SECRET_ACCESSKEY')
      },
      get alias() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_SECRET_ACCESSKEY')
      },
      get message() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_MESSAGE_SECRET_ACCESSKEY')
      },
    },
    {
      name: 'bucketName',
      type: 'input',
      default: userConfig.bucketName,
      required: true,
      get prefix() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_BUCKET')
      },
      get alias() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_BUCKET')
      },
      get message() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_MESSAGE_BUCKET')
      },
    },
    {
      name: 'uploadPath',
      type: 'input',
      default: userConfig.uploadPath,
      required: false,
      get prefix() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_UPLOADPATH')
      },
      get alias() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_UPLOADPATH')
      },
      get message() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_MESSAGE_UPLOADPATH')
      },
    },
    {
      name: 'region',
      type: 'input',
      default: userConfig.region,
      required: false,
      get prefix() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_REGION')
      },
      get alias() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_REGION')
      },
      get message() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_MESSAGE_REGION')
      },
    },
    {
      name: 'endpoint',
      type: 'input',
      default: userConfig.endpoint,
      required: false,
      get prefix() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_ENDPOINT')
      },
      get alias() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_ENDPOINT')
      },
      get message() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_MESSAGE_ENDPOINT')
      },
    },
    {
      name: 'proxy',
      type: 'input',
      default: userConfig.proxy,
      required: false,
      get prefix() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_PROXY')
      },
      get alias() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_PROXY')
      },
      get message() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_MESSAGE_PROXY')
      },
    },
    {
      name: 'urlPrefix',
      type: 'input',
      default: userConfig.urlPrefix,
      required: false,
      get prefix() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_URLPREFIX')
      },
      get alias() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_URLPREFIX')
      },
      get message() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_MESSAGE_URLPREFIX')
      },
    },
    {
      name: 'options',
      type: 'input',
      default: userConfig.options || '',
      required: false,
      get prefix() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_OPTIONS')
      },
      get alias() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_OPTIONS')
      },
      get message() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_MESSAGE_OPTIONS')
      },
    },
    {
      name: 'pathStyleAccess',
      type: 'confirm',
      default: userConfig.pathStyleAccess || false,
      required: false,
      get prefix() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_PATHSTYLEACCESS')
      },
      get alias() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_PATHSTYLEACCESS')
      },
      get message() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_MESSAGE_PATHSTYLEACCESS')
      },
    },
    {
      name: 'rejectUnauthorized',
      type: 'confirm',
      default: userConfig.rejectUnauthorized || false,
      required: false,
      get prefix() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_REJECTUNAUTHORIZED')
      },
      get alias() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_REJECTUNAUTHORIZED')
      },
      get message() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_MESSAGE_REJECTUNAUTHORIZED')
      },
    },
    {
      name: 'acl',
      type: 'list',
      default: userConfig.acl || 'auto',
      choices: [
        {
          get name() {
            return ctx.i18n.t('PICBED_AWSS3PLIST_ACL_AUTO')
          },
          value: 'auto',
        },
        'private',
        'public-read',
        'public-read-write',
        'authenticated-read',
        'aws-exec-read',
        'bucket-owner-read',
        'bucket-owner-full-control',
      ],
      required: false,
      get prefix() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_ACL')
      },
      get alias() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_ACL')
      },
      get message() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_MESSAGE_ACL')
      },
    },
    {
      name: 'disableBucketPrefixToURL',
      type: 'confirm',
      default: formatDisableBucketPrefixToURL(userConfig.disableBucketPrefixToURL) || false,
      required: false,
      get prefix() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_DISABLEBUCKETPREFIXTOURL')
      },
      get alias() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_DISABLEBUCKETPREFIXTOURL')
      },
      get message() {
        return ctx.i18n.t('PICBED_AWSS3PLIST_MESSAGE_DISABLEBUCKETPREFIXTOURL')
      },
    },
  ]
  return config
}

/** Registers the built-in S3-compatible storage uploader and its configuration form on the client. */
export default function register(ctx: IPicGo): void {
  ctx.helper.uploader.register(buildInUploaderNames['aws-s3-plist'], {
    get name() {
      return ctx.i18n.t('PICBED_AWSS3PLIST')
    },
    handle,
    config,
  })
}
