import multer from 'multer'

export function createBoundedMemoryStorage(sizeLimits) {
  return {
    _handleFile(_request, file, callback) {
      const sizeLimit = sizeLimits[file.mimetype]
      if (!Number.isSafeInteger(sizeLimit) || sizeLimit < 1) {
        return callback(new Error('No upload size limit is configured for this media type.'))
      }

      let size = 0
      let exceededLimit = false
      let callbackCalled = false
      const chunks = []
      const finish = (error, details) => {
        if (callbackCalled) return
        callbackCalled = true
        callback(error, details)
      }

      file.stream.on('limit', () => {
        exceededLimit = true
        chunks.length = 0
      })
      file.stream.on('data', (chunk) => {
        size += chunk.length
        if (exceededLimit || size > sizeLimit) {
          exceededLimit = true
          chunks.length = 0
          return
        }
        chunks.push(chunk)
      })
      file.stream.once('error', (error) => finish(error))
      file.stream.once('end', () => {
        if (exceededLimit || file.stream.truncated) {
          return finish(new multer.MulterError('LIMIT_FILE_SIZE'))
        }
        return finish(null, { buffer: Buffer.concat(chunks, size), size })
      })
    },
    _removeFile(_request, file, callback) {
      delete file.buffer
      callback(null)
    },
  }
}

export function createUploadConcurrencyLimit(maxConcurrent) {
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new Error('The upload concurrency limit must be a positive integer.')
  }

  let activeUploads = 0
  return (request, response, next) => {
    if (activeUploads >= maxConcurrent) {
      return response.status(429).json({
        error: 'Too many media uploads are in progress. Try again shortly.',
      })
    }

    activeUploads += 1
    let released = false
    const release = () => {
      if (released) return
      released = true
      activeUploads -= 1
      response.off('finish', release)
      response.off('close', releaseOnClose)
    }
    const releaseOnClose = () => {
      if (!request.file) release()
    }
    request.releaseMediaUploadSlot = release
    response.once('finish', release)
    response.once('close', releaseOnClose)
    return next()
  }
}

export function withUploadConcurrencySlot(handler) {
  return async (request, response, next) => {
    try {
      return await handler(request, response, next)
    } catch (error) {
      return next(error)
    } finally {
      request.releaseMediaUploadSlot?.()
    }
  }
}
