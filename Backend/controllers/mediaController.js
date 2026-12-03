import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const supportedRawMimeTypes = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
])

function mediaMetadata(cloudinary, asset) {
  const urlOptions = {
    resource_type: asset.resource_type,
    secure: true,
    sign_url: true,
    type: 'authenticated',
    version: asset.version,
  }
  if (asset.resource_type !== 'raw') urlOptions.format = asset.format

  return {
    secureUrl: cloudinary.url(asset.public_id, urlOptions),
    publicId: asset.public_id,
    resourceType: asset.resource_type,
    format: asset.format,
    bytes: asset.bytes,
    width: asset.width,
    height: asset.height,
  }
}

function imageExtension(format) {
  if (format === 'jpeg' || format === 'jpg') return 'jpg'
  if (format === 'png' || format === 'webp') return format
  return null
}

export function createMediaController({
  cloudinary,
  getImageMimeType,
  sanitizeFileName,
  updateProfilePicture,
  broadcastProfileUpdate,
  removeAvatarFile,
  enqueueCloudinaryCleanup,
  persistAttachmentMessage,
  broadcastAttachmentMessage,
}) {
  function uploadImage(buffer, folder) {
    return uploadAsset(buffer, folder, 'image')
  }

  function uploadAsset(buffer, folder, resourceType, fileName = '') {
    const rawExtension = resourceType === 'raw'
      ? fileName.match(/\.(pdf|docx|xlsx|pptx)$/i)?.[0].toLowerCase()
      : ''
    if (resourceType === 'raw' && !rawExtension) {
      return Promise.reject(new Error('Unsupported raw media extension.'))
    }

    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream({
        folder,
        overwrite: false,
        public_id: `${randomUUID()}${rawExtension}`,
        resource_type: resourceType,
        type: 'authenticated',
        use_filename: false,
      }, (error, result) => {
        if (error) return reject(error)
        if (!result) return reject(new Error('Cloudinary returned no upload result.'))
        return resolve(result)
      })
      Readable.from(buffer).pipe(uploadStream)
    })
  }

  async function destroyImage(publicId) {
    if (
      typeof publicId !== 'string'
      || !/^chat-app\/avatars\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(publicId)
    ) {
      throw new Error('Stored Cloudinary image identifier is invalid.')
    }

    const result = await cloudinary.uploader.destroy(publicId, {
      invalidate: true,
      resource_type: 'image',
      type: 'authenticated',
    })
    if (!['ok', 'not found'].includes(result.result)) {
      throw new Error(`Cloudinary deletion returned "${result.result}".`)
    }
  }

  async function destroyChatMedia(publicId, resourceType) {
    const validResourceType = ['image', 'video', 'raw'].includes(resourceType)
    const publicIdPattern = resourceType === 'raw'
      ? /^chat-app\/messages\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|docx|xlsx|pptx)$/i
      : /^chat-app\/messages\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (
      typeof publicId !== 'string'
      || !validResourceType
      || !publicIdPattern.test(publicId)
    ) {
      throw new Error('Stored Cloudinary attachment identifier is invalid.')
    }

    const result = await cloudinary.uploader.destroy(publicId, {
      invalidate: true,
      resource_type: resourceType,
      type: 'authenticated',
    })
    if (!['ok', 'not found'].includes(result.result)) {
      throw new Error(`Cloudinary deletion returned "${result.result}".`)
    }
  }

  async function destroyCloudinaryAsset(publicId, resourceType) {
    if (
      resourceType === 'image'
      && typeof publicId === 'string'
      && /^chat-app\/avatars\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(publicId)
    ) {
      return destroyImage(publicId)
    }
    return destroyChatMedia(publicId, resourceType)
  }

  async function cleanupUnreferencedAsset(publicId, resourceType, description, destroy) {
    if (!publicId) return
    try {
      await destroy(publicId, resourceType)
    } catch (error) {
      console.error(`Unable to remove ${description} from Cloudinary:`, error.message)
      try {
        await enqueueCloudinaryCleanup(publicId, resourceType)
      } catch (queueError) {
        console.error(
          `Unable to queue cleanup for ${description}:`,
          queueError.message,
        )
      }
    }
  }

  async function cleanupImage(publicId, description) {
    return cleanupUnreferencedAsset(
      publicId,
      'image',
      description,
      () => destroyImage(publicId),
    )
  }

  async function cleanupChatMedia(publicId, resourceType, description) {
    return cleanupUnreferencedAsset(
      publicId,
      resourceType,
      description,
      destroyChatMedia,
    )
  }

  async function uploadProfilePicture(request, response, next) {
    if (!request.file) {
      return response.status(400).json({ error: 'Choose a profile picture to upload.' })
    }
    const mimeType = getImageMimeType(request.file.buffer)
    if (!mimeType || mimeType !== request.file.mimetype) {
      return response.status(400).json({ error: 'The uploaded file is not a supported image.' })
    }

    let asset
    try {
      asset = await uploadImage(request.file.buffer, 'chat-app/avatars')
    } catch (error) {
      console.error('Unable to upload profile picture to Cloudinary:', error.message)
      return response.status(502).json({ error: 'Profile picture upload failed. Please try again.' })
    }

    const extension = imageExtension(asset.format)
    if (!extension) {
      await cleanupImage(asset.public_id, 'unsupported profile picture')
      return response.status(502).json({ error: 'Cloudinary returned an unsupported image format.' })
    }

    let update
    try {
      update = await updateProfilePicture(request.user.id, {
        imageKey: `${randomUUID()}.${extension}`,
        publicId: asset.public_id,
        secureUrl: asset.secure_url,
        version: asset.version,
        fileName: sanitizeFileName(request.file.originalname) || `profile-picture.${extension}`,
        mimeType,
        sizeBytes: request.file.size,
      })
    } catch (error) {
      await cleanupImage(asset.public_id, 'unreferenced profile picture')
      return next(error)
    }

    if (!update) {
      await cleanupImage(asset.public_id, 'unreferenced profile picture')
      return response.status(404).json({ error: 'Your account is no longer available.' })
    }

    let profile
    try {
      profile = await broadcastProfileUpdate(update.row)
    } catch (error) {
      console.error('Unable to broadcast profile picture update:', error.message)
      return next(error)
    }

    if (update.previousImageKey && !update.previousPublicId) {
      try {
        await removeAvatarFile(update.previousImageKey)
      } catch (error) {
        console.error('Unable to remove the previous local profile picture:', error.message)
      }
    }

    return response.json({ profile, media: mediaMetadata(cloudinary, asset) })
  }

  async function uploadChatMedia(request, response, isGroup, attachment, next) {
    let asset
    try {
      asset = await uploadAsset(
        request.file.buffer,
        'chat-app/messages',
        attachment.cloudinaryResourceType,
        attachment.fileName,
      )
    } catch (error) {
      console.error('Unable to upload chat attachment to Cloudinary:', error.message)
      return response.status(502).json({ error: 'Attachment upload failed. Please try again.' })
    }
    if (asset.resource_type !== attachment.cloudinaryResourceType) {
      await cleanupChatMedia(
        asset.public_id,
        asset.resource_type,
        'attachment with an unexpected Cloudinary resource type',
      )
      return response.status(502).json({ error: 'Cloudinary returned an unexpected media type.' })
    }

    const attachmentWithCloudinary = {
      ...attachment,
      cloudinaryPublicId: asset.public_id,
      cloudinarySecureUrl: asset.secure_url,
      cloudinaryVersion: asset.version,
      cloudinaryResourceType: asset.resource_type,
    }
    let saved
    try {
      saved = await persistAttachmentMessage(request, isGroup, attachmentWithCloudinary)
    } catch (error) {
      await cleanupChatMedia(asset.public_id, asset.resource_type, 'unreferenced chat attachment')
      return next(error)
    }

    if (saved.error) {
      await cleanupChatMedia(asset.public_id, asset.resource_type, 'unreferenced chat attachment')
      return response.status(404).json({ error: saved.error })
    }

    try {
      await broadcastAttachmentMessage(saved, isGroup, request.user.id)
    } catch (error) {
      console.error('Unable to broadcast chat attachment message:', error.message)
      return next(error)
    }

    return response.status(201).json({
      message: saved.message,
      media: mediaMetadata(cloudinary, asset),
    })
  }

  async function streamCloudinaryImage(response, asset) {
    if (
      typeof asset.publicId !== 'string'
      || !/^chat-app\/(avatars|messages)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(asset.publicId)
    ) {
      throw new Error('Stored Cloudinary image identifier is invalid.')
    }

    const format = asset.mimeType === 'image/jpeg'
      ? 'jpg'
      : asset.mimeType.slice('image/'.length)
    const secureUrl = cloudinary.url(asset.publicId, {
      format,
      resource_type: 'image',
      secure: true,
      sign_url: true,
      type: 'authenticated',
      version: asset.version,
    })
    const upstream = await fetch(secureUrl)
    if (!upstream.ok || !upstream.body) {
      throw new Error(`Cloudinary image request failed with HTTP ${upstream.status}.`)
    }

    response
      .status(200)
      .set('Cache-Control', 'private, no-store')
      .set('X-Content-Type-Options', 'nosniff')
      .type(asset.mimeType)
    await pipeline(Readable.fromWeb(upstream.body), response)
  }

  async function streamCloudinaryAttachment(request, response, asset) {
    const resourceType = asset.resourceType || 'image'
    const isRaw = resourceType === 'raw'
    const isVideo = resourceType === 'video'
    const validResourceType = ['image', 'video', 'raw'].includes(resourceType)
    const expectedResourceType = asset.mimeType.startsWith('image/')
      ? 'image'
      : asset.mimeType.startsWith('video/')
        ? 'video'
        : supportedRawMimeTypes.has(asset.mimeType)
          ? 'raw'
          : null
    const publicIdPattern = isRaw
      ? /^chat-app\/messages\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|docx|xlsx|pptx)$/i
      : /^chat-app\/messages\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (
      typeof asset.publicId !== 'string'
      || !validResourceType
      || resourceType !== expectedResourceType
      || !publicIdPattern.test(asset.publicId)
    ) {
      throw new Error('Stored Cloudinary attachment identifier is invalid.')
    }

    const urlOptions = {
      resource_type: resourceType,
      secure: true,
      sign_url: true,
      type: 'authenticated',
      version: asset.version,
    }
    if (!isRaw) {
      const formats = {
        'image/jpeg': 'jpg',
        'image/png': 'png',
        'image/webp': 'webp',
        'video/mp4': 'mp4',
        'video/webm': 'webm',
      }
      urlOptions.format = formats[asset.mimeType]
      if (!urlOptions.format) throw new Error('Stored attachment MIME type is invalid.')
    }

    const headers = {}
    const range = request.headers.range
    if (isVideo && range) {
      if (!/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) {
        response.set('Accept-Ranges', 'bytes')
        return response.status(416).end()
      }
      headers.Range = range
    }

    const secureUrl = cloudinary.url(asset.publicId, urlOptions)
    const upstream = await fetch(secureUrl, { headers })
    if (upstream.status === 416) {
      response.status(416).set('Accept-Ranges', 'bytes')
      const contentRange = upstream.headers.get('content-range')
      if (contentRange) response.set('Content-Range', contentRange)
      response.end()
      return
    }
    if (!upstream.ok || !upstream.body) {
      throw new Error(`Cloudinary attachment request failed with HTTP ${upstream.status}.`)
    }

    response
      .status(upstream.status)
      .set('Cache-Control', 'private, no-store')
      .set('X-Content-Type-Options', 'nosniff')
      .type(asset.mimeType)
    if (isVideo) {
      response.set('Accept-Ranges', 'bytes')
      const contentRange = upstream.headers.get('content-range')
      if (contentRange) response.set('Content-Range', contentRange)
    }
    const contentLength = upstream.headers.get('content-length')
    if (contentLength) response.set('Content-Length', contentLength)
    if (isRaw) {
      const fileName = typeof asset.fileName === 'string' ? asset.fileName : 'attachment'
      response
        .set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`)
        .set('Content-Security-Policy', "default-src 'none'; sandbox")
    } else {
      response.set('Content-Disposition', 'inline')
    }
    await pipeline(Readable.fromWeb(upstream.body), response)
  }

  return {
    destroyImage,
    destroyChatMedia,
    destroyCloudinaryAsset,
    streamCloudinaryAttachment,
    streamCloudinaryImage,
    uploadChatMedia,
    uploadProfilePicture,
  }
}
