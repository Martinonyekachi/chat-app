import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import {
  createBoundedMemoryStorage,
  createUploadConcurrencyLimit,
  withUploadConcurrencySlot,
} from '../services/mediaUploadGuards.js'

function storeFile(storage, mimetype, contents) {
  const stream = new PassThrough()
  const result = new Promise((resolve) => {
    storage._handleFile({}, { mimetype, stream }, (error, details) => {
      resolve({ error, details })
    })
  })
  stream.end(contents)
  return result
}

test('bounded upload storage buffers valid files below their MIME limit', async () => {
  const storage = createBoundedMemoryStorage({ 'image/jpeg': 4 })
  const { error, details } = await storeFile(storage, 'image/jpeg', 'data')

  assert.equal(error, null)
  assert.equal(details.size, 4)
  assert.equal(details.buffer.toString(), 'data')
})

test('bounded upload storage rejects file bytes above the MIME limit', async () => {
  const storage = createBoundedMemoryStorage({ 'application/pdf': 4 })
  const { error, details } = await storeFile(storage, 'application/pdf', 'large')

  assert.equal(error.code, 'LIMIT_FILE_SIZE')
  assert.equal(details, undefined)
})

test('media upload concurrency gate releases its slot after a disconnected request finishes', async () => {
  const gate = createUploadConcurrencyLimit(1)
  const firstRequest = { file: { buffer: Buffer.from('file') } }
  const firstResponse = new EventEmitter()
  const rejectedResponse = new EventEmitter()
  const nextResponse = new EventEmitter()
  const responses = [firstResponse, rejectedResponse, nextResponse]
  responses.forEach((response) => {
    response.status = (status) => {
      response.statusCode = status
      return response
    }
    response.json = (body) => {
      response.body = body
      return response
    }
  })
  let nextCalls = 0
  let finishHandler
  let routePromise

  gate(firstRequest, firstResponse, () => {
    routePromise = withUploadConcurrencySlot(
      () => new Promise((resolve) => { finishHandler = resolve }),
    )(firstRequest, firstResponse, () => {})
    nextCalls += 1
  })
  gate({}, rejectedResponse, () => { nextCalls += 1 })
  assert.equal(rejectedResponse.statusCode, 429)
  assert.equal(nextCalls, 1)

  firstResponse.emit('close')
  gate({}, rejectedResponse, () => { nextCalls += 1 })
  assert.equal(rejectedResponse.statusCode, 429)

  finishHandler()
  await routePromise
  gate({}, nextResponse, () => { nextCalls += 1 })
  assert.equal(nextCalls, 2)

  nextResponse.emit('close')
  nextResponse.emit('finish')
})
