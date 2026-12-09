import 'dotenv/config'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { basename, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import bcrypt from 'bcryptjs'
import cookieParser from 'cookie-parser'
import cors from 'cors'
import express from 'express'
import { rateLimit } from 'express-rate-limit'
import jwt from 'jsonwebtoken'
import multer from 'multer'
import yauzl from 'yauzl'
import { Server as SocketServer } from 'socket.io'
import cloudinary from './config/cloudinary.js'
import { createMediaController } from './controllers/mediaController.js'
import { createCloudinaryCleanupService } from './services/cloudinaryCleanup.js'
import {
  createBoundedMemoryStorage,
  createUploadConcurrencyLimit,
  withUploadConcurrencySlot,
} from './services/mediaUploadGuards.js'
import { initializeDatabase, pool } from './database.js'

const port = Number(process.env.PORT || 3001)
const jwtSecret = process.env.JWT_SECRET
const cookieName = 'muse_session'
const jwtIssuer = 'muse-api'
const jwtAudience = 'muse-web'
const isProduction = process.env.NODE_ENV === 'production'
const avatarDirectory = join(fileURLToPath(new URL('.', import.meta.url)), 'uploads', 'avatars')
const groupPictureDirectory = join(fileURLToPath(new URL('.', import.meta.url)), 'uploads', 'groups')
const attachmentDirectory = join(fileURLToPath(new URL('.', import.meta.url)), 'uploads', 'attachments')
const avatarMimeTypes = new Set(['image/jpeg', 'image/png', 'image/webp'])
const allowedReactionEmojis = new Set(['👍', '❤️', '😂', '😮', '😢', '🙏', '🎉'])
const maxImageAttachmentSize = 5 * 1024 * 1024
const maxDocumentAttachmentSize = 10 * 1024 * 1024
const maxVideoAttachmentSize = 50 * 1024 * 1024
const attachmentMimeRules = {
  'image/jpeg': {
    extensions: new Set(['.jpg', '.jpeg']),
    category: 'image',
    messageType: 'image',
    resourceType: 'image',
    sizeLimit: maxImageAttachmentSize,
  },
  'image/png': {
    extensions: new Set(['.png']),
    category: 'image',
    messageType: 'image',
    resourceType: 'image',
    sizeLimit: maxImageAttachmentSize,
  },
  'image/webp': {
    extensions: new Set(['.webp']),
    category: 'image',
    messageType: 'image',
    resourceType: 'image',
    sizeLimit: maxImageAttachmentSize,
  },
  'video/mp4': {
    extensions: new Set(['.mp4']),
    category: 'video',
    messageType: 'video',
    resourceType: 'video',
    sizeLimit: maxVideoAttachmentSize,
  },
  'video/webm': {
    extensions: new Set(['.webm']),
    category: 'video',
    messageType: 'video',
    resourceType: 'video',
    sizeLimit: maxVideoAttachmentSize,
  },
  'application/pdf': {
    extensions: new Set(['.pdf']),
    category: 'document',
    messageType: 'file',
    resourceType: 'raw',
    sizeLimit: maxDocumentAttachmentSize,
  },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
    extensions: new Set(['.docx']),
    category: 'document',
    messageType: 'file',
    resourceType: 'raw',
    sizeLimit: maxDocumentAttachmentSize,
  },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {
    extensions: new Set(['.xlsx']),
    category: 'document',
    messageType: 'file',
    resourceType: 'raw',
    sizeLimit: maxDocumentAttachmentSize,
  },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': {
    extensions: new Set(['.pptx']),
    category: 'document',
    messageType: 'file',
    resourceType: 'raw',
    sizeLimit: maxDocumentAttachmentSize,
  },
}
const attachmentGalleryMimeTypes = {
  photos: ['image/jpeg', 'image/png', 'image/webp'],
  videos: ['video/mp4', 'video/webm'],
  documents: [
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ],
}
const allowedOrigins = new Set(
  (process.env.WEB_ORIGIN || 'http://localhost:5173,http://127.0.0.1:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
)

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be a valid TCP port.')
}
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.')
}

class UnsupportedImageTypeError extends Error {}
class UnsupportedAttachmentTypeError extends Error {}

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0, parts: 1 },
  fileFilter: (_request, file, callback) => {
    if (!avatarMimeTypes.has(file.mimetype)) {
      return callback(new UnsupportedImageTypeError('Only JPEG, PNG, or WebP images are supported.'))
    }
    return callback(null, true)
  },
})

const attachmentUpload = multer({
  storage: createBoundedMemoryStorage(
    Object.fromEntries(
      Object.entries(attachmentMimeRules).map(([mimeType, rule]) => [
        mimeType,
        rule.sizeLimit,
      ]),
    ),
  ),
  fileFilter: (_request, file, callback) => {
    const fileName = sanitizeAttachmentName(file.originalname)
    const extension = extname(fileName).toLowerCase()
    const rule = attachmentMimeRules[file.mimetype]
    if (!rule || !rule.extensions.has(extension)) {
      return callback(new UnsupportedAttachmentTypeError('Unsupported attachment type.'))
    }
    return callback(null, true)
  },
  limits: {
    fileSize: maxVideoAttachmentSize,
    files: 1,
    fields: 0,
    parts: 1,
  },
})

const app = express()
const httpServer = createServer(app)
app.set('trust proxy', 1)

const io = new SocketServer(httpServer, {
  allowRequest: (request, callback) => {
    const origin = request.headers.origin
    callback(null, typeof origin === 'string' && allowedOrigins.has(origin))
  },
  cors: {
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.has(origin)) return callback(null, true)
      return callback(new Error('Origin is not allowed.'))
    },
    credentials: true,
  },
})
const onlineUsers = new Set()
const messageRateWindows = new Map()
const groupTypingSockets = new Map()
let cloudinaryCleanupService
const mediaUploadConcurrencyLimit = createUploadConcurrencyLimit(2)

app.disable('x-powered-by')
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.has(origin)) return callback(null, true)
    return callback(new Error('Origin is not allowed.'))
  },
  credentials: true,
  exposedHeaders: ['Accept-Ranges', 'Content-Length', 'Content-Range'],
}))
app.use((request, response, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return next()
  const origin = request.get('origin')
  if (!origin || !allowedOrigins.has(origin)) {
    return response.status(403).json({ error: 'Request origin is not allowed.' })
  }
  return next()
})
app.use(express.json({ limit: '12kb' }))
app.use(cookieParser())

const authRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_request, response) => {
    response.status(429).json({ error: 'Too many attempts. Please try again later.' })
  },
})
const messagingRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_request, response) => {
    response.status(429).json({ error: 'Too many requests. Please try again later.' })
  },
})
const profileUpdateRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_request, response) => {
    response.status(429).json({ error: 'Too many profile updates. Please try again later.' })
  },
})
const attachmentRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_request, response) => {
    response.status(429).json({ error: 'Too many file uploads. Please try again later.' })
  },
})

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function isValidEmail(email) {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}

function readTokenFromCookieHeader(header = '') {
  const cookie = header.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${cookieName}=`))
  return cookie ? cookie.slice(cookieName.length + 1) : null
}

function getRequestToken(request) {
  return request.cookies[cookieName] || null
}

async function loadMessageMutationContextForUser(
  client,
  isGroup,
  conversationId,
  messageId,
  userId,
) {
  if (isGroup) {
    const membership = await client.query(
      `SELECT group_row.id::text, member.joined_at
       FROM group_conversations group_row
       JOIN group_members member
         ON member.group_id = group_row.id
        AND member.user_id = $2::bigint
        AND member.left_at IS NULL
       WHERE group_row.id = $1::bigint
       FOR SHARE OF group_row, member`,
      [conversationId, userId],
    )
    if (!membership.rowCount) return { error: 'Group not found.', status: 404 }

    const result = await client.query(
      `SELECT message.id::text, message.sender_id::text, message.content,
              message.message_type, message.created_at, message.edited_at,
              message.deleted_for_everyone_at,
              (message.created_at >= clock_timestamp() - INTERVAL '15 minutes')
                AS within_action_window
       FROM group_messages message
       WHERE message.id = $1::bigint
         AND message.group_id = $2::bigint
         AND message.created_at >= $3
       FOR UPDATE`,
      [messageId, conversationId, membership.rows[0].joined_at],
    )
    if (!result.rowCount) return { error: 'Message not found.', status: 404 }

    const recipients = await client.query(
      `SELECT user_id::text
       FROM group_members
       WHERE group_id = $1::bigint AND left_at IS NULL`,
      [conversationId],
    )
    return {
      message: result.rows[0],
      recipientIds: recipients.rows.map((row) => row.user_id),
    }
  }

  const membership = await client.query(
    `SELECT user_one_id::text, user_two_id::text
     FROM conversations
     WHERE id = $1::bigint
       AND (user_one_id = $2::bigint OR user_two_id = $2::bigint)
     FOR SHARE`,
    [conversationId, userId],
  )
  if (!membership.rowCount) {
    return { error: 'Conversation not found.', status: 404 }
  }

  const result = await client.query(
    `SELECT message.id::text, message.sender_id::text, message.content,
            message.message_type, message.created_at, message.edited_at,
            message.deleted_for_everyone_at,
            (message.created_at >= clock_timestamp() - INTERVAL '15 minutes')
              AS within_action_window
     FROM messages message
     WHERE message.id = $1::bigint AND message.conversation_id = $2::bigint
     FOR UPDATE`,
    [messageId, conversationId],
  )
  if (!result.rowCount) return { error: 'Message not found.', status: 404 }
  const conversation = membership.rows[0]
  return {
    message: result.rows[0],
    recipientIds: [conversation.user_one_id, conversation.user_two_id],
  }
}

async function deleteMessageForEveryone(client, {
  userId,
  isGroup,
  conversationId,
  messageId,
  attachmentId = null,
}) {
  const context = await loadMessageMutationContextForUser(
    client,
    isGroup,
    conversationId,
    messageId,
    userId,
  )
  if (context.error) return context

  const message = context.message
  if (message.sender_id !== userId) {
    return { error: 'Only the message sender can delete it.', status: 403 }
  }
  if (message.deleted_for_everyone_at) {
    return { error: 'This message has already been deleted.', status: 409 }
  }
  if (!message.within_action_window) {
    return {
      error: 'Messages can only be deleted for everyone within 15 minutes.',
      status: 403,
    }
  }

  const parentColumn = isGroup ? 'group_message_id' : 'message_id'
  const attachmentValues = [messageId]
  const attachmentIdClause = attachmentId
    ? 'AND id = $2::bigint'
    : ''
  if (attachmentId) attachmentValues.push(attachmentId)
  const attachedFiles = await client.query(
    `SELECT id::text
     FROM message_attachments
     WHERE ${parentColumn} = $1::bigint ${attachmentIdClause}`,
    attachmentValues,
  )
  if (attachmentId && !attachedFiles.rowCount) {
    return { error: 'Attachment not found.', status: 404 }
  }

  const table = isGroup ? 'group_messages' : 'messages'
  const parentForeignKey = isGroup ? 'group_id' : 'conversation_id'
  const deleted = await client.query(
    `UPDATE ${table}
     SET content = NULL, message_type = 'deleted',
         deleted_for_everyone_at = clock_timestamp(), deleted_by_id = $3::bigint
     WHERE id = $1::bigint AND ${parentForeignKey} = $2::bigint
     RETURNING deleted_for_everyone_at`,
    [messageId, conversationId, userId],
  )
  if (!deleted.rowCount) {
    return { error: 'Message not found.', status: 404 }
  }

  const removedAttachments = await client.query(
    `DELETE FROM message_attachments
     WHERE ${parentColumn} = $1::bigint
     RETURNING storage_key::text, cloudinary_public_id,
               COALESCE(cloudinary_resource_type, 'image') AS cloudinary_resource_type`,
    [messageId],
  )
  for (const attachment of removedAttachments.rows) {
    if (attachment.cloudinary_public_id) {
      await cloudinaryCleanupService.enqueue(
        attachment.cloudinary_public_id,
        attachment.cloudinary_resource_type,
        client,
      )
    }
  }
  await client.query(
    `DELETE FROM message_reactions WHERE ${parentColumn} = $1::bigint`,
    [messageId],
  )
  await client.query(
    `DELETE FROM message_edits WHERE ${parentColumn} = $1::bigint`,
    [messageId],
  )

  return {
    deletedAt: deleted.rows[0].deleted_for_everyone_at,
    messageCreatedAt: message.created_at,
    messageId,
    recipientIds: context.recipientIds,
    localAttachmentKeys: removedAttachments.rows
      .filter((attachment) => !attachment.cloudinary_public_id)
      .map((attachment) => attachment.storage_key),
  }
}

function verifyToken(token) {
  if (!token) return null

  try {
    const payload = jwt.verify(token, jwtSecret, {
      algorithms: ['HS256'],
      issuer: jwtIssuer,
      audience: jwtAudience,
    })
    return typeof payload === 'object' && typeof payload.sub === 'string'
      ? payload
      : null
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return null
    }
    throw error
  }
}

function verifySocketTicket(ticket) {
  if (typeof ticket !== 'string') return null

  try {
    const payload = jwt.verify(ticket, jwtSecret, {
      algorithms: ['HS256'],
      issuer: 'muse-socket',
      audience: 'muse-socket',
    })
    if (
      typeof payload !== 'object'
      || payload.purpose !== 'socket'
      || typeof payload.sub !== 'string'
      || typeof payload.sessionId !== 'string'
      || !Number.isInteger(payload.sessionExpiresAt)
    ) {
      return null
    }

    return {
      ...payload,
      jti: payload.sessionId,
      exp: payload.sessionExpiresAt,
    }
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return null
    }
    throw error
  }
}

function createSessionToken(userId, rememberMe) {
  const durationMs = rememberMe ? 7 * 24 * 60 * 60 * 1000 : 8 * 60 * 60 * 1000
  const tokenId = randomUUID()
  const token = jwt.sign({ sub: String(userId) }, jwtSecret, {
    algorithm: 'HS256',
    expiresIn: Math.floor(durationMs / 1000),
    issuer: jwtIssuer,
    audience: jwtAudience,
    jwtid: tokenId,
  })

  return {
    token,
    tokenId,
    expiresAt: new Date(Date.now() + durationMs),
    durationMs,
  }
}

async function saveSession(connection, userId, session) {
  await connection.query(
    'INSERT INTO auth_sessions (token_id, user_id, expires_at) VALUES ($1, $2, $3)',
    [session.tokenId, userId, session.expiresAt],
  )
}

function setSessionCookie(response, session, rememberMe) {
  response.set('Cache-Control', 'no-store')
  response.cookie(cookieName, session.token, {
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? 'none' : 'lax',
    maxAge: rememberMe ? session.durationMs : undefined,
    path: '/',
  })
}

async function hasActiveSession(payload) {
  if (!payload || typeof payload.jti !== 'string') return false

  const result = await pool.query(
    `SELECT 1 FROM auth_sessions
     WHERE token_id = $1 AND user_id = $2 AND expires_at > NOW()`,
    [payload.jti, payload.sub],
  )
  return result.rowCount > 0
}

async function revokeSession(payload) {
  if (!(await hasActiveSession(payload))) return

  await pool.query('DELETE FROM auth_sessions WHERE token_id = $1', [payload.jti])
  for (const socket of io.sockets.sockets.values()) {
    if (socket.data.tokenId === payload.jti) socket.disconnect(true)
  }
}

async function authenticate(request, response, next) {
  const payload = verifyToken(getRequestToken(request))
  if (!(await hasActiveSession(payload))) {
    response.clearCookie(cookieName, {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? 'none' : 'lax',
      path: '/',
    })
    return response.status(401).json({ error: 'Your session has expired. Please sign in again.' })
  }

  const result = await pool.query(
    `SELECT id::text, username, email, display_name, bio, profile_image_path
     FROM users WHERE id = $1`,
    [payload.sub],
  )
  if (!result.rows[0]) {
    response.clearCookie(cookieName, {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? 'none' : 'lax',
      path: '/',
    })
    return response.status(401).json({ error: 'Your account is no longer available.' })
  }

  request.user = result.rows[0]
  return next()
}

function validId(value) {
  return typeof value === 'string'
    && /^[1-9]\d{0,18}$/.test(value)
    && (value.length < 19 || value <= '9223372036854775807')
}

function parseMessageLimit(value) {
  if (value === undefined) return 50
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null
  const limit = Number(value)
  if (!Number.isSafeInteger(limit) || limit < 1) return null
  return Math.min(limit, 100)
}

function encodeMessageCursor(row) {
  return Buffer.from(JSON.stringify({
    createdAt: row.cursor_created_at,
    id: row.id,
  })).toString('base64url')
}

function decodeMessageCursor(value) {
  if (
    typeof value !== 'string'
    || value.length > 512
    || !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    return null
  }

  try {
    const cursor = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (
      !validId(cursor?.id)
      || typeof cursor.createdAt !== 'string'
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(cursor.createdAt)
      || Number.isNaN(Date.parse(cursor.createdAt))
      || encodeMessageCursor({
        cursor_created_at: cursor.createdAt,
        id: cursor.id,
      }) !== value
    ) {
      return null
    }
    return { createdAt: cursor.createdAt, id: cursor.id }
  } catch {
    return null
  }
}

function getAvatarMimeType(buffer) {
  if (
    buffer.length >= 3
    && buffer[0] === 0xff
    && buffer[1] === 0xd8
    && buffer[2] === 0xff
  ) {
    return 'image/jpeg'
  }
  if (
    buffer.length >= 8
    && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png'
  }
  if (
    buffer.length >= 12
    && buffer.toString('ascii', 0, 4) === 'RIFF'
    && buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp'
  }
  return null
}

function validAttachmentKey(value) {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
}

function sanitizeAttachmentName(value) {
  if (typeof value !== 'string') return null
  const fileName = basename(value.replace(/\\/g, '/'))
    .split('')
    .filter((character) => {
      const code = character.charCodeAt(0)
      return !(
        code <= 0x1f
        || (code >= 0x7f && code <= 0x9f)
        || (code >= 0x202a && code <= 0x202e)
        || (code >= 0x2066 && code <= 0x2069)
      )
    })
    .join('')
    .trim()
  const extension = extname(fileName).toLowerCase()
  const baseName = fileName.slice(0, fileName.length - extname(fileName).length).trim()
  if (!baseName || !extension) return null
  const availableLength = 180 - Array.from(extension).length
  if (availableLength < 1) return null
  return `${Array.from(baseName).slice(0, availableLength).join('')}${extension}`
}

function hasRequiredOfficeOpenXmlEntries(buffer, requiredEntry) {
  return new Promise((resolve) => {
    yauzl.fromBuffer(buffer, {
      lazyEntries: true,
      autoClose: true,
      validateEntrySizes: true,
    }, (error, zipFile) => {
      if (error) {
        return resolve(false)
      }

      let entryCount = 0
      let totalUncompressedSize = 0
      let hasContentTypes = false
      let hasRequiredEntry = false
      let settled = false
      const finish = (valid) => {
        if (settled) return
        settled = true
        resolve(valid)
      }

      zipFile.on('entry', (entry) => {
        entryCount += 1
        totalUncompressedSize += entry.uncompressedSize
        if (
          entryCount > 5000
          || totalUncompressedSize > 50 * 1024 * 1024
          || (entry.generalPurposeBitFlag & 1) !== 0
        ) {
          zipFile.close()
          finish(false)
          return
        }
        if (entry.fileName === '[Content_Types].xml') hasContentTypes = true
        if (entry.fileName === requiredEntry) hasRequiredEntry = true
        zipFile.readEntry()
      })
      zipFile.once('end', () => finish(hasContentTypes && hasRequiredEntry))
      zipFile.once('error', () => finish(false))
      zipFile.readEntry()
    })
  })
}

function getVideoMimeType(buffer, extension) {
  if (
    extension === '.mp4'
    && buffer.length >= 12
    && buffer.toString('ascii', 4, 8) === 'ftyp'
  ) {
    const brand = buffer.toString('ascii', 8, 12)
    if (brand.startsWith('iso') || brand.startsWith('mp4') || ['avc1', 'M4V '].includes(brand)) {
      return 'video/mp4'
    }
  }
  if (
    extension === '.webm'
    && buffer.length >= 4
    && buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
  ) {
    return 'video/webm'
  }
  return null
}

async function inspectAttachment(file) {
  const fileName = sanitizeAttachmentName(file.originalname)
  if (!fileName || !Buffer.isBuffer(file.buffer)) {
    return { error: 'Choose a supported image, video, PDF, DOCX, XLSX, or PPTX file.', status: 400 }
  }

  const extension = extname(fileName).toLowerCase()
  const prefix = file.buffer.subarray(0, 12)

  let mimeType = getAvatarMimeType(prefix)
  if (!mimeType && prefix.toString('ascii', 0, 5) === '%PDF-') {
    mimeType = 'application/pdf'
  }
  if (!mimeType && prefix.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    const officeFormats = {
      '.docx': {
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        requiredEntry: 'word/document.xml',
      },
      '.xlsx': {
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        requiredEntry: 'xl/workbook.xml',
      },
      '.pptx': {
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        requiredEntry: 'ppt/presentation.xml',
      },
    }
    const officeFormat = officeFormats[extension]
    if (
      officeFormat
      && await hasRequiredOfficeOpenXmlEntries(file.buffer, officeFormat.requiredEntry)
    ) {
      mimeType = officeFormat.mimeType
    }
  }
  if (!mimeType) mimeType = getVideoMimeType(file.buffer, extension)

  const rule = attachmentMimeRules[mimeType]
  if (
    !mimeType
    || file.mimetype !== mimeType
    || !rule?.extensions.has(extension)
  ) {
    return { error: 'The file contents do not match a supported file type.', status: 400 }
  }

  if (file.size > rule.sizeLimit) {
    return {
      error: rule.category === 'image'
        ? 'Images must be 5 MB or smaller.'
        : rule.category === 'video'
          ? 'Videos must be 50 MB or smaller.'
          : 'Documents must be 10 MB or smaller.',
      status: 413,
    }
  }

  return {
    attachment: {
      storageKey: randomUUID(),
      fileName,
      mimeType,
      sizeBytes: file.size,
      messageType: rule.messageType,
      cloudinaryResourceType: rule.resourceType,
    },
  }
}

async function removeAttachmentFile(key) {
  if (!validAttachmentKey(key)) return
  try {
    await unlink(join(attachmentDirectory, key))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function mapProfile(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name || row.username,
    bio: row.bio || '',
    profilePictureUrl: row.profile_image_path
      ? `/users/${row.id}/profile-picture/${row.profile_image_path}`
      : null,
  }
}

function mapAuthenticatedUser(row) {
  return {
    ...mapProfile(row),
    email: row.email,
  }
}

async function broadcastProfileUpdate(row) {
  const profile = mapProfile(row)
  for (const socket of io.sockets.sockets.values()) {
    if (socket.data.user?.id !== profile.id) continue
    socket.data.user.display_name = row.display_name
    socket.data.user.bio = row.bio
    socket.data.user.profile_image_path = row.profile_image_path
    socket.data.user.profile_image_public_id = row.profile_image_public_id
    socket.data.user.profile_image_secure_url = row.profile_image_secure_url
    socket.data.user.profile_image_version = row.profile_image_version
  }

  const result = await pool.query(
    `SELECT participant_id FROM (
       SELECT CASE
         WHEN user_one_id = $1::bigint THEN user_two_id::text
         ELSE user_one_id::text
       END AS participant_id
       FROM conversations
       WHERE user_one_id = $1::bigint OR user_two_id = $1::bigint
       UNION
       SELECT user_id::text AS participant_id
       FROM group_members
       WHERE group_id IN (
         SELECT group_id FROM group_members
         WHERE user_id = $1::bigint AND left_at IS NULL
       )
         AND left_at IS NULL
     ) recipients`,
    [profile.id],
  )
  const recipients = new Set([profile.id, ...result.rows.map((row) => row.participant_id)])
  for (const recipientId of recipients) {
    io.to(`user:${recipientId}`).emit('profile:updated', profile)
  }
  return profile
}

function parseImageUpload(fieldName, label) {
  return (request, response, next) => {
    avatarUpload.single(fieldName)(request, response, (error) => {
      if (!error) return next()
      if (error instanceof multer.MulterError) {
        const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400
        return response.status(status).json({
          error: status === 413
            ? `${label} must be 5 MB or smaller.`
            : 'Invalid image upload.',
        })
      }
      if (error instanceof UnsupportedImageTypeError) {
        return response.status(400).json({ error: `${label} must be JPEG, PNG, or WebP.` })
      }
      return next(error)
    })
  }
}

const parseAvatarUpload = parseImageUpload('avatar', 'Profile picture')
const parseGroupPictureUpload = parseImageUpload('picture', 'Group picture')

function parseAttachmentUpload(request, response, next) {
  attachmentUpload.single('attachment')(request, response, (error) => {
    if (!error) return next()
    if (error instanceof UnsupportedAttachmentTypeError) {
      return response.status(400).json({
        error: 'Choose a supported image, MP4/WebM video, PDF, DOCX, XLSX, or PPTX file.',
      })
    }
    if (error instanceof multer.MulterError) {
      const tooLarge = error.code === 'LIMIT_FILE_SIZE'
      return response.status(tooLarge ? 413 : 400).json({
        error: tooLarge
          ? 'Images must be 5 MB, documents 10 MB, and videos 50 MB or smaller.'
          : 'Invalid attachment upload.',
      })
    }
    return next(error)
  })
}

function validImageKey(value) {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/.test(value)
}

async function removeStoredImage(key, directory) {
  if (!validImageKey(key)) return
  try {
    await unlink(join(directory, key))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

const removeAvatarFile = (key) => removeStoredImage(key, avatarDirectory)
const removeGroupPictureFile = (key) => removeStoredImage(key, groupPictureDirectory)

async function updateProfilePicture(userId, image) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const current = await client.query(
      `SELECT profile_image_path, profile_image_public_id
       FROM users WHERE id = $1::bigint FOR UPDATE`,
      [userId],
    )
    if (!current.rowCount) {
      await client.query('ROLLBACK')
      return null
    }

    const updated = await client.query(
      `UPDATE users
       SET profile_image_path = $2,
           profile_image_public_id = $3,
           profile_image_secure_url = $4,
           profile_image_version = $5,
           profile_image_file_name = $6,
           profile_image_mime_type = $7,
           profile_image_size_bytes = $8,
           profile_image_uploaded_at = CASE
             WHEN $3::text IS NULL THEN NULL
             ELSE NOW()
           END
       WHERE id = $1::bigint
       RETURNING id::text, username, display_name, bio, profile_image_path,
                 profile_image_public_id, profile_image_secure_url, profile_image_version`,
      [
        userId,
        image?.imageKey || null,
        image?.publicId || null,
        image?.secureUrl || null,
        image?.version || null,
        image?.fileName || null,
        image?.mimeType || null,
        image?.sizeBytes ?? null,
      ],
    )
    const previousPublicId = current.rows[0].profile_image_public_id
    const nextPublicId = image?.publicId || null
    if (previousPublicId && previousPublicId !== nextPublicId) {
      await cloudinaryCleanupService.enqueue(previousPublicId, 'image', client)
    }
    await client.query('COMMIT')
    return {
      row: updated.rows[0],
      previousImageKey: current.rows[0].profile_image_path,
      previousPublicId,
    }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function updateGroupPicture(groupId, userId, imageKey) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const authorization = await lockGroupAdmin(client, groupId, userId)
    if (!authorization.ok) {
      await client.query('ROLLBACK')
      return authorization
    }
    const current = await client.query(
      'SELECT picture_path FROM group_conversations WHERE id = $1::bigint FOR UPDATE',
      [groupId],
    )
    if (!current.rowCount) {
      await client.query('ROLLBACK')
      return null
    }

    const updated = await client.query(
      `UPDATE group_conversations
       SET picture_path = $2, updated_at = NOW()
       WHERE id = $1::bigint
       RETURNING id::text, name, picture_path, created_by::text, created_at, updated_at`,
      [groupId, imageKey],
    )
    const memberCount = await client.query(
      `SELECT COUNT(*)::text AS member_count FROM group_members
       WHERE group_id = $1::bigint AND left_at IS NULL`,
      [groupId],
    )
    await client.query('COMMIT')
    return {
      row: { ...updated.rows[0], member_count: memberCount.rows[0].member_count },
      previousImageKey: current.rows[0].picture_path,
    }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

function requireGroupMember(adminOnly = false) {
  return (request, response, next) => {
    const { groupId } = request.params
    if (!validId(groupId)) {
      return response.status(400).json({ error: 'Invalid group.' })
    }

    pool.query(
      `SELECT g.id::text, g.name, g.picture_path, g.created_by::text,
              g.created_at, g.updated_at, member.role, member.joined_at
       FROM group_conversations g
       JOIN group_members member
         ON member.group_id = g.id
        AND member.user_id = $2::bigint
        AND member.left_at IS NULL
       WHERE g.id = $1::bigint`,
      [groupId, request.user.id],
    ).then((result) => {
      const group = result.rows[0]
      if (!group) {
        return response.status(404).json({ error: 'Group not found.' })
      }
      if (adminOnly && group.role !== 'admin') {
        return response.status(403).json({ error: 'Only group admins can make this change.' })
      }
      request.group = group
      return next()
    }).catch(next)
  }
}

function requireConversationMember(request, response, next) {
  const { conversationId } = request.params
  if (!validId(conversationId)) {
    return response.status(400).json({ error: 'Invalid conversation.' })
  }

  pool.query(
    `SELECT id::text FROM conversations
     WHERE id = $1::bigint
       AND (user_one_id = $2::bigint OR user_two_id = $2::bigint)`,
    [conversationId, request.user.id],
  ).then((result) => {
    if (!result.rowCount) {
      return response.status(404).json({ error: 'Conversation not found.' })
    }
    return next()
  }).catch(next)
}

async function lockGroupAdmin(client, groupId, userId) {
  const group = await client.query(
    'SELECT id::text FROM group_conversations WHERE id = $1::bigint FOR UPDATE',
    [groupId],
  )
  if (!group.rowCount) return { error: 'missing' }

  const membership = await client.query(
    `SELECT role FROM group_members
     WHERE group_id = $1::bigint AND user_id = $2::bigint AND left_at IS NULL
     FOR UPDATE`,
    [groupId, userId],
  )
  if (!membership.rowCount) return { error: 'not-member' }
  if (membership.rows[0].role !== 'admin') return { error: 'forbidden' }
  return { ok: true }
}

function mapMessage(row) {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    senderUsername: row.sender_username,
    senderDisplayName: row.sender_display_name || row.sender_username,
    senderProfilePictureUrl: row.sender_profile_image_path
      ? `/users/${row.sender_id}/profile-picture/${row.sender_profile_image_path}`
      : null,
    content: row.content,
    messageType: row.message_type || 'text',
    editedAt: row.edited_at || null,
    deletedAt: row.deleted_for_everyone_at || null,
    reactions: mapReactions(row.reactions),
    attachment: row.attachment_id
      ? {
          id: row.attachment_id,
          name: row.attachment_file_name,
          mimeType: row.attachment_mime_type,
          sizeBytes: Number(row.attachment_size_bytes),
          url: `/attachments/${row.attachment_id}`,
        }
      : null,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
    readAt: row.read_at,
  }
}

function groupPictureUrl(row) {
  return row.picture_path
    ? `/groups/${row.id}/picture/${row.picture_path}`
    : null
}

function mapGroupSummary(row) {
  return {
    id: row.id,
    name: row.name,
    pictureUrl: groupPictureUrl(row),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    memberCount: Number(row.member_count || 0),
    role: row.role || null,
    lastMessage: row.last_message || '',
    lastMessageAt: row.last_message_at || null,
  }
}

function mapGroupMessage(row) {
  return {
    id: row.id,
    groupId: row.group_id,
    senderId: row.sender_id,
    senderUsername: row.sender_username,
    senderDisplayName: row.sender_display_name || row.sender_username,
    senderProfilePictureUrl: row.sender_profile_image_path
      ? `/users/${row.sender_id}/profile-picture/${row.sender_profile_image_path}`
      : null,
    content: row.content,
    messageType: row.message_type || 'text',
    editedAt: row.edited_at || null,
    deletedAt: row.deleted_for_everyone_at || null,
    reactions: mapReactions(row.reactions),
    attachment: row.attachment_id
      ? {
          id: row.attachment_id,
          name: row.attachment_file_name,
          mimeType: row.attachment_mime_type,
          sizeBytes: Number(row.attachment_size_bytes),
          url: `/attachments/${row.attachment_id}`,
        }
      : null,
    createdAt: row.created_at,
    deliveredAt: row.recipient_delivered_at,
    readAt: row.recipient_read_at,
    deliveredCount: row.delivered_count == null ? null : Number(row.delivered_count),
    readCount: row.read_count == null ? null : Number(row.read_count),
    recipientCount: row.recipient_count == null ? null : Number(row.recipient_count),
  }
}

function mapReactions(reactions) {
  if (!Array.isArray(reactions)) return []
  return reactions.map((reaction) => ({
    emoji: reaction.emoji,
    count: Number(reaction.count),
    users: Array.isArray(reaction.users)
      ? reaction.users.map((reactor) => ({
          id: reactor.id,
          username: reactor.username,
          displayName: reactor.displayName || reactor.username,
        }))
      : [],
  }))
}

async function persistAttachmentMessage(request, isGroup, attachment) {
  const client = await pool.connect()
  let message
  let recipientId = null
  let memberIds = []

  try {
    await client.query('BEGIN')
    if (isGroup) {
      const membership = await client.query(
        `SELECT group_row.id
         FROM group_conversations group_row
         JOIN group_members member
           ON member.group_id = group_row.id
          AND member.user_id = $2::bigint
          AND member.left_at IS NULL
         WHERE group_row.id = $1::bigint
         FOR SHARE OF group_row, member`,
        [request.group.id, request.user.id],
      )
      if (!membership.rowCount) {
        await client.query('ROLLBACK')
        return { error: 'Group not found.' }
      }

      const inserted = await client.query(
        `INSERT INTO group_messages (group_id, sender_id, content, message_type, created_at)
         VALUES ($1::bigint, $2::bigint, NULL, $3, clock_timestamp())
         RETURNING id::text, group_id::text, sender_id::text, content, message_type, created_at`,
        [request.group.id, request.user.id, attachment.messageType],
      )
      const saved = inserted.rows[0]
      const attachmentRow = await client.query(
        `INSERT INTO message_attachments
           (group_message_id, storage_key, file_name, mime_type, size_bytes,
            cloudinary_public_id, cloudinary_secure_url, cloudinary_version,
            cloudinary_resource_type)
         VALUES ($1::bigint, $2::uuid, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id::text AS attachment_id, file_name AS attachment_file_name,
                   mime_type AS attachment_mime_type, size_bytes::text AS attachment_size_bytes`,
        [
          saved.id,
          attachment.storageKey,
          attachment.fileName,
          attachment.mimeType,
          attachment.sizeBytes,
          attachment.cloudinaryPublicId || null,
          attachment.cloudinarySecureUrl || null,
          attachment.cloudinaryVersion || null,
          attachment.cloudinaryResourceType || null,
        ],
      )
      await client.query(
        `INSERT INTO group_message_receipts (message_id, recipient_id)
         SELECT $1::bigint, member.user_id
         FROM group_members member
         WHERE member.group_id = $2::bigint
           AND member.user_id <> $3::bigint
           AND member.left_at IS NULL`,
        [saved.id, request.group.id, request.user.id],
      )
      const [receiptCounts, activeMembers] = await Promise.all([
        client.query(
          `SELECT (COUNT(*) FILTER (WHERE delivered_at IS NOT NULL))::text
                    AS delivered_count,
                  (COUNT(*) FILTER (WHERE read_at IS NOT NULL))::text AS read_count,
                  COUNT(*)::text AS recipient_count
           FROM group_message_receipts
           WHERE message_id = $1::bigint`,
          [saved.id],
        ),
        client.query(
          `SELECT user_id::text FROM group_members
           WHERE group_id = $1::bigint AND left_at IS NULL`,
          [request.group.id],
        ),
      ])
      memberIds = activeMembers.rows.map((row) => row.user_id)
      message = mapGroupMessage({
        ...saved,
        ...attachmentRow.rows[0],
        sender_username: request.user.username,
        sender_display_name: request.user.display_name,
        sender_profile_image_path: request.user.profile_image_path,
        recipient_delivered_at: null,
        recipient_read_at: null,
        ...receiptCounts.rows[0],
      })
    } else {
      const membership = await client.query(
        `SELECT user_one_id::text, user_two_id::text
         FROM conversations
         WHERE id = $1::bigint
           AND (user_one_id = $2::bigint OR user_two_id = $2::bigint)
         FOR SHARE`,
        [request.params.conversationId, request.user.id],
      )
      if (!membership.rowCount) {
        await client.query('ROLLBACK')
        return { error: 'Conversation not found.' }
      }
      const conversation = membership.rows[0]
      recipientId = conversation.user_one_id === request.user.id
        ? conversation.user_two_id
        : conversation.user_one_id

      const inserted = await client.query(
        `INSERT INTO messages (conversation_id, sender_id, content, message_type)
         VALUES ($1::bigint, $2::bigint, NULL, $3)
         RETURNING id::text, conversation_id::text, sender_id::text,
                   content, message_type, created_at, delivered_at, read_at`,
        [request.params.conversationId, request.user.id, attachment.messageType],
      )
      const attachmentRow = await client.query(
        `INSERT INTO message_attachments
           (message_id, storage_key, file_name, mime_type, size_bytes,
            cloudinary_public_id, cloudinary_secure_url, cloudinary_version,
            cloudinary_resource_type)
         VALUES ($1::bigint, $2::uuid, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id::text AS attachment_id, file_name AS attachment_file_name,
                   mime_type AS attachment_mime_type, size_bytes::text AS attachment_size_bytes`,
        [
          inserted.rows[0].id,
          attachment.storageKey,
          attachment.fileName,
          attachment.mimeType,
          attachment.sizeBytes,
          attachment.cloudinaryPublicId || null,
          attachment.cloudinarySecureUrl || null,
          attachment.cloudinaryVersion || null,
          attachment.cloudinaryResourceType || null,
        ],
      )
      message = mapMessage({
        ...inserted.rows[0],
        ...attachmentRow.rows[0],
        sender_username: request.user.username,
        sender_display_name: request.user.display_name,
        sender_profile_image_path: request.user.profile_image_path,
      })
    }

    await client.query('COMMIT')
    return { message, recipientId, memberIds }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function broadcastAttachmentMessage(saved, isGroup, senderId) {
  if (isGroup) {
    for (const memberId of saved.memberIds) {
      io.to(`user:${memberId}`).emit('group:message:new', saved.message)
      if (memberId !== senderId) {
        broadcastUnreadChanged(memberId, 'group', saved.message.groupId)
      }
    }
    return
  }

  io.to(`user:${saved.recipientId}`).emit('message:new', saved.message)
  io.to(`user:${senderId}`).emit('message:new', saved.message)
  broadcastUnreadChanged(saved.recipientId, 'direct', saved.message.conversationId)
}

async function handleAttachmentUpload(request, response, isGroup, next) {
  const file = request.file
  if (!file) {
    return response.status(400).json({ error: 'Choose a file to send.' })
  }

  try {
    const inspected = await inspectAttachment(file)
    if (inspected.error) {
      return response.status(inspected.status).json({ error: inspected.error })
    }

    return await mediaController.uploadChatMedia(
      request,
      response,
      isGroup,
      inspected.attachment,
      next,
    )
  } catch (error) {
    console.error('Unable to save attachment message:', error.message)
    return response.status(500).json({ error: 'Attachment message could not be saved.' })
  }
}

const mediaController = createMediaController({
  cloudinary,
  getImageMimeType: getAvatarMimeType,
  sanitizeFileName: sanitizeAttachmentName,
  updateProfilePicture,
  broadcastProfileUpdate,
  removeAvatarFile,
  enqueueCloudinaryCleanup: (publicId, resourceType) => (
    cloudinaryCleanupService.enqueue(publicId, resourceType)
  ),
  persistAttachmentMessage,
  broadcastAttachmentMessage,
})
cloudinaryCleanupService = createCloudinaryCleanupService({
  pool,
  destroyAsset: (publicId, resourceType) => (
    mediaController.destroyCloudinaryAsset(publicId, resourceType)
  ),
})

function addGroupTypingSocket(groupId, userId, socket) {
  let groupUsers = groupTypingSockets.get(groupId)
  if (!groupUsers) {
    groupUsers = new Map()
    groupTypingSockets.set(groupId, groupUsers)
  }
  let userSockets = groupUsers.get(userId)
  if (!userSockets) {
    userSockets = new Set()
    groupUsers.set(userId, userSockets)
  }
  const isFirstSocket = userSockets.size === 0
  userSockets.add(socket.id)
  socket.data.typingGroups.add(groupId)
  return isFirstSocket
}

function removeGroupTypingSocket(groupId, userId, socket) {
  const groupUsers = groupTypingSockets.get(groupId)
  const userSockets = groupUsers?.get(userId)
  if (!userSockets) return false
  userSockets.delete(socket.id)
  socket.data.typingGroups.delete(groupId)
  if (userSockets.size) return false
  groupUsers.delete(userId)
  if (!groupUsers.size) groupTypingSockets.delete(groupId)
  return true
}

function stopGroupTypingForUser(groupId, userId) {
  const groupUsers = groupTypingSockets.get(groupId)
  const userSockets = groupUsers?.get(userId)
  if (!userSockets) return
  groupUsers.delete(userId)
  if (!groupUsers.size) groupTypingSockets.delete(groupId)
  for (const socketId of userSockets) {
    io.sockets.sockets.get(socketId)?.data.typingGroups.delete(groupId)
  }
  io.to(`group:${groupId}`).except(`user:${userId}`).emit('group:typing:stop', {
    groupId,
    userId,
  })
}

function broadcastMessageStatuses(rows, status) {
  const grouped = new Map()
  for (const row of rows) {
    const key = `${row.conversation_id}:${row.sender_id}`
    let update = grouped.get(key)
    if (!update) {
      update = {
        conversationId: row.conversation_id,
        senderId: row.sender_id,
        messageIds: [],
        timestamp: status === 'read' ? row.read_at : row.delivered_at,
      }
      grouped.set(key, update)
    }
    update.messageIds.push(row.id)
  }

  for (const update of grouped.values()) {
    io.to(`user:${update.senderId}`).emit('message:status', {
      conversationId: update.conversationId,
      messageIds: update.messageIds,
      status,
      timestamp: update.timestamp,
    })
  }
}

function broadcastGroupReceiptChanges(rows, status, recipientId) {
  const grouped = new Map()
  for (const row of rows) {
    const key = `${row.group_id}:${row.sender_id}`
    let update = grouped.get(key)
    if (!update) {
      update = {
        groupId: row.group_id,
        senderId: row.sender_id,
        messageIds: [],
        timestamp: status === 'read' ? row.read_at : row.delivered_at,
      }
      grouped.set(key, update)
    }
    update.messageIds.push(row.message_id)
  }
  for (const update of grouped.values()) {
    io.to(`user:${update.senderId}`).emit('group:message:receipt', {
      groupId: update.groupId,
      messageIds: update.messageIds,
      userId: recipientId,
      status,
      timestamp: update.timestamp,
    })
  }
}

async function markGroupReceipts(groupId, recipientId, messageIds, status) {
  const client = await pool.connect()
  let deliveredRows = []
  let readRows = []
  try {
    await client.query('BEGIN')
    const membership = await client.query(
      `SELECT group_row.id
       FROM group_conversations group_row
       JOIN group_members member
         ON member.group_id = group_row.id
        AND member.user_id = $2::bigint
        AND member.left_at IS NULL
       WHERE group_row.id = $1::bigint
       FOR SHARE OF group_row, member`,
      [groupId, recipientId],
    )
    if (!membership.rowCount) {
      await client.query('ROLLBACK')
      return false
    }

    deliveredRows = (await client.query(
      `UPDATE group_message_receipts receipt
       SET delivered_at = NOW()
       FROM group_messages message
       WHERE receipt.message_id = message.id
         AND message.group_id = $1::bigint
         AND message.sender_id <> $2::bigint
         AND receipt.recipient_id = $2::bigint
         AND receipt.message_id = ANY($3::bigint[])
         AND receipt.delivered_at IS NULL
       RETURNING receipt.message_id::text, message.group_id::text,
                 message.sender_id::text, receipt.delivered_at, receipt.read_at`,
      [groupId, recipientId, messageIds],
    )).rows
    if (status === 'read') {
      readRows = (await client.query(
        `UPDATE group_message_receipts receipt
         SET delivered_at = COALESCE(receipt.delivered_at, NOW()),
             read_at = NOW()
         FROM group_messages message
         WHERE receipt.message_id = message.id
           AND message.group_id = $1::bigint
           AND message.sender_id <> $2::bigint
           AND receipt.recipient_id = $2::bigint
           AND receipt.message_id = ANY($3::bigint[])
           AND receipt.read_at IS NULL
         RETURNING receipt.message_id::text, message.group_id::text,
                   message.sender_id::text, receipt.delivered_at, receipt.read_at`,
        [groupId, recipientId, messageIds],
      )).rows
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
  broadcastGroupReceiptChanges(deliveredRows, 'delivered', recipientId)
  broadcastGroupReceiptChanges(readRows, 'read', recipientId)
  if (readRows.length) broadcastUnreadChanged(recipientId, 'group', groupId)
  return true
}

function broadcastUnreadChanged(userId, conversationType, conversationId) {
  io.to(`user:${userId}`).emit('notifications:unread:changed', {
    conversationType,
    conversationId,
  })
}

async function loadNotificationSummary(userId) {
  const [preferencesResult, directResult, groupResult, muteResult] = await Promise.all([
    pool.query(
      'SELECT enabled, show_preview FROM notification_preferences WHERE user_id = $1::bigint',
      [userId],
    ),
    pool.query(
      `SELECT message.conversation_id::text AS conversation_id,
              COUNT(*)::int AS unread_count
       FROM conversations conversation
       JOIN messages message ON message.conversation_id = conversation.id
       WHERE (conversation.user_one_id = $1::bigint OR conversation.user_two_id = $1::bigint)
         AND message.sender_id <> $1::bigint
         AND message.read_at IS NULL
         AND message.message_type <> 'deleted'
         AND message.deleted_for_everyone_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM message_user_deletions hidden
           WHERE hidden.message_id = message.id
             AND hidden.user_id = $1::bigint
         )
       GROUP BY message.conversation_id`,
      [userId],
    ),
    pool.query(
      `SELECT message.group_id::text AS group_id, COUNT(*)::int AS unread_count
       FROM group_members membership
       JOIN group_messages message
         ON message.group_id = membership.group_id
        AND message.created_at >= membership.joined_at
       JOIN group_message_receipts receipt
         ON receipt.message_id = message.id
        AND receipt.recipient_id = $1::bigint
        AND receipt.read_at IS NULL
       WHERE membership.user_id = $1::bigint
         AND membership.left_at IS NULL
         AND message.sender_id <> $1::bigint
         AND message.message_type <> 'deleted'
         AND message.deleted_for_everyone_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM message_user_deletions hidden
           WHERE hidden.group_message_id = message.id
             AND hidden.user_id = $1::bigint
         )
       GROUP BY message.group_id`,
      [userId],
    ),
    pool.query(
      `SELECT conversation_id::text, group_id::text
       FROM conversation_notification_mutes
       WHERE user_id = $1::bigint`,
      [userId],
    ),
  ])
  const preferences = preferencesResult.rows[0]
  const conversations = [
    ...directResult.rows.map((row) => ({
      type: 'direct',
      id: row.conversation_id,
      unreadCount: row.unread_count,
    })),
    ...groupResult.rows.map((row) => ({
      type: 'group',
      id: row.group_id,
      unreadCount: row.unread_count,
    })),
  ]

  return {
    preferences: {
      enabled: preferences?.enabled ?? true,
      showPreview: preferences?.show_preview ?? false,
    },
    totalUnread: conversations.reduce((total, conversation) => total + conversation.unreadCount, 0),
    conversations,
    mutedConversations: muteResult.rows.map((row) => (
      row.group_id
        ? { type: 'group', id: row.group_id }
        : { type: 'direct', id: row.conversation_id }
    )),
  }
}

app.get('/api/health', async (_request, response) => {
  await pool.query('SELECT 1')
  response.json({ status: 'ok' })
})

app.post('/api/auth/register', authRateLimit, async (request, response) => {
  const body = request.body
  const username = typeof body?.username === 'string' ? body.username.trim() : ''
  const email = normalizeEmail(body?.email)
  const password = body?.password

  if (!/^[A-Za-z0-9_]{2,32}$/.test(username) || !isValidEmail(email)) {
    return response.status(400).json({
      error: 'Use a 2–32 character username (letters, numbers, underscores) and a valid email address.',
    })
  }
  if (
    typeof password !== 'string'
    || password.length < 8
    || Buffer.byteLength(password, 'utf8') > 72
  ) {
    return response.status(400).json({ error: 'Password must be between 8 and 72 bytes.' })
  }

  const existing = await pool.query(
    'SELECT email, username FROM users WHERE LOWER(email) = $1 OR LOWER(username) = LOWER($2)',
    [email, username],
  )
  if (existing.rows.some((user) => user.email.toLowerCase() === email)) {
    return response.status(409).json({ error: 'An account with that email already exists.' })
  }
  if (existing.rows.length) {
    return response.status(409).json({ error: 'That username is already taken.' })
  }

  const passwordHash = await bcrypt.hash(password, 12)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await client.query(
      `INSERT INTO users (username, display_name, email, password_hash)
       VALUES ($1, $1, $2, $3)
       RETURNING id::text, username, email, display_name, bio, profile_image_path`,
      [username, email, passwordHash],
    )
    const user = mapAuthenticatedUser(result.rows[0])
    const rememberMe = body.rememberMe === true
    const session = createSessionToken(user.id, rememberMe)
    await saveSession(client, user.id, session)
    await client.query('COMMIT')
    setSessionCookie(response, session, rememberMe)
    return response.status(201).json({ user })
  } catch (error) {
    await client.query('ROLLBACK')
    if (error.code === '23505' && error.constraint === 'users_email_lower_unique') {
      return response.status(409).json({ error: 'An account with that email already exists.' })
    }
    if (error.code === '23505' && error.constraint === 'users_username_lower_unique') {
      return response.status(409).json({ error: 'That username is already taken.' })
    }
    throw error
  } finally {
    client.release()
  }
})

app.post('/api/auth/login', authRateLimit, async (request, response) => {
  const email = normalizeEmail(request.body?.email)
  const password = request.body?.password
  if (
    !isValidEmail(email)
    || typeof password !== 'string'
    || Buffer.byteLength(password, 'utf8') > 72
  ) {
    return response.status(401).json({ error: 'Invalid email or password.' })
  }

  const result = await pool.query(
    `SELECT id::text, username, email, password_hash, display_name, bio, profile_image_path
     FROM users WHERE LOWER(email) = $1`,
    [email],
  )
  const user = result.rows[0]
  const passwordHash = user?.password_hash
    || '$2b$12$C6UzMDM.H6dfI/f/IKcEe.5LBY6nBVI8w4bVj5x1GS3p8jHZbXb9K'
  const passwordMatches = await bcrypt.compare(password, passwordHash)
  if (!user || !passwordMatches) {
    return response.status(401).json({ error: 'Invalid email or password.' })
  }

  const rememberMe = request.body.rememberMe === true
  const session = createSessionToken(user.id, rememberMe)
  await saveSession(pool, user.id, session)
  setSessionCookie(response, session, rememberMe)
  return response.json({ user: mapAuthenticatedUser(user) })
})

app.get('/api/auth/me', authenticate, (request, response) => {
  response.json({ user: mapAuthenticatedUser(request.user) })
})

app.get('/api/auth/socket-ticket', authenticate, messagingRateLimit, (request, response) => {
  const session = verifyToken(getRequestToken(request))
  if (!session) {
    return response.status(401).json({ error: 'Your session has expired. Please sign in again.' })
  }

  response.set('Cache-Control', 'no-store')
  const ticket = jwt.sign({
    sub: session.sub,
    sessionId: session.jti,
    sessionExpiresAt: session.exp,
    purpose: 'socket',
  }, jwtSecret, {
    algorithm: 'HS256',
    expiresIn: '60s',
    issuer: 'muse-socket',
    audience: 'muse-socket',
  })
  return response.json({ ticket })
})

app.get('/api/notifications/summary', authenticate, messagingRateLimit, async (request, response) => {
  const summary = await loadNotificationSummary(request.user.id)
  return response.json(summary)
})

app.patch('/api/notifications/preferences', authenticate, messagingRateLimit, async (request, response) => {
  const body = request.body
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return response.status(400).json({ error: 'Notification preferences must be a JSON object.' })
  }
  const keys = Object.keys(body)
  if (
    !keys.length
    || keys.some((key) => !['enabled', 'showPreview'].includes(key))
    || (Object.hasOwn(body, 'enabled') && typeof body.enabled !== 'boolean')
    || (Object.hasOwn(body, 'showPreview') && typeof body.showPreview !== 'boolean')
  ) {
    return response.status(400).json({ error: 'Provide valid notification preferences.' })
  }

  const result = await pool.query(
    `INSERT INTO notification_preferences (user_id, enabled, show_preview)
     VALUES ($1::bigint, COALESCE($2::boolean, TRUE), COALESCE($3::boolean, FALSE))
     ON CONFLICT (user_id) DO UPDATE
     SET enabled = COALESCE($2::boolean, notification_preferences.enabled),
         show_preview = COALESCE($3::boolean, notification_preferences.show_preview),
         updated_at = clock_timestamp()
     RETURNING enabled, show_preview`,
    [
      request.user.id,
      Object.hasOwn(body, 'enabled') ? body.enabled : null,
      Object.hasOwn(body, 'showPreview') ? body.showPreview : null,
    ],
  )
  const preferences = {
    enabled: result.rows[0].enabled,
    showPreview: result.rows[0].show_preview,
  }
  io.to(`user:${request.user.id}`).emit('notifications:preferences:updated', preferences)
  return response.json({ preferences })
})

app.put(
  '/api/conversations/:conversationId/notifications/mute',
  authenticate,
  messagingRateLimit,
  requireConversationMember,
  async (request, response) => {
    await pool.query(
      `INSERT INTO conversation_notification_mutes (user_id, conversation_id)
       VALUES ($1::bigint, $2::bigint)
       ON CONFLICT (user_id, conversation_id)
         WHERE conversation_id IS NOT NULL
       DO NOTHING`,
      [request.user.id, request.params.conversationId],
    )
    io.to(`user:${request.user.id}`).emit('notifications:mute:updated', {
      conversationType: 'direct',
      conversationId: request.params.conversationId,
      muted: true,
    })
    return response.json({ muted: true })
  },
)

app.delete(
  '/api/conversations/:conversationId/notifications/mute',
  authenticate,
  messagingRateLimit,
  requireConversationMember,
  async (request, response) => {
    await pool.query(
      `DELETE FROM conversation_notification_mutes
       WHERE user_id = $1::bigint AND conversation_id = $2::bigint`,
      [request.user.id, request.params.conversationId],
    )
    io.to(`user:${request.user.id}`).emit('notifications:mute:updated', {
      conversationType: 'direct',
      conversationId: request.params.conversationId,
      muted: false,
    })
    return response.json({ muted: false })
  },
)

app.put(
  '/api/groups/:groupId/notifications/mute',
  authenticate,
  messagingRateLimit,
  requireGroupMember(),
  async (request, response) => {
    await pool.query(
      `INSERT INTO conversation_notification_mutes (user_id, group_id)
       VALUES ($1::bigint, $2::bigint)
       ON CONFLICT (user_id, group_id)
         WHERE group_id IS NOT NULL
       DO NOTHING`,
      [request.user.id, request.group.id],
    )
    io.to(`user:${request.user.id}`).emit('notifications:mute:updated', {
      conversationType: 'group',
      conversationId: request.group.id,
      muted: true,
    })
    return response.json({ muted: true })
  },
)

app.delete(
  '/api/groups/:groupId/notifications/mute',
  authenticate,
  messagingRateLimit,
  requireGroupMember(),
  async (request, response) => {
    await pool.query(
      `DELETE FROM conversation_notification_mutes
       WHERE user_id = $1::bigint AND group_id = $2::bigint`,
      [request.user.id, request.group.id],
    )
    io.to(`user:${request.user.id}`).emit('notifications:mute:updated', {
      conversationType: 'group',
      conversationId: request.group.id,
      muted: false,
    })
    return response.json({ muted: false })
  },
)

app.post('/api/auth/logout', async (request, response) => {
  const payload = verifyToken(getRequestToken(request))
  await revokeSession(payload)

  response.clearCookie(cookieName, {
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? 'none' : 'lax',
    path: '/',
  })
  response.status(204).end()
})

app.get('/api/users/:userId/profile', authenticate, async (request, response) => {
  const { userId } = request.params
  if (!validId(userId)) {
    return response.status(400).json({ error: 'Invalid user.' })
  }

  const result = await pool.query(
    `SELECT id::text, username, display_name, bio, profile_image_path
     FROM users WHERE id = $1::bigint`,
    [userId],
  )
  if (!result.rowCount) return response.status(404).json({ error: 'User not found.' })
  return response.json({ profile: mapProfile(result.rows[0]) })
})

app.patch('/api/users/me/profile', authenticate, profileUpdateRateLimit, async (request, response) => {
  const body = request.body
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return response.status(400).json({ error: 'Profile details must be a JSON object.' })
  }

  const hasDisplayName = Object.hasOwn(body, 'displayName')
  const hasBio = Object.hasOwn(body, 'bio')
  if (!hasDisplayName && !hasBio) {
    return response.status(400).json({ error: 'Provide a display name or bio to update.' })
  }

  let displayName = request.user.display_name
  if (hasDisplayName) {
    if (typeof body.displayName !== 'string') {
      return response.status(400).json({ error: 'Display name must be text.' })
    }
    displayName = body.displayName.trim()
    if (!displayName || displayName.length > 80) {
      return response.status(400).json({ error: 'Display name must contain 1–80 characters.' })
    }
  }

  let bio = request.user.bio
  if (hasBio) {
    if (typeof body.bio !== 'string') {
      return response.status(400).json({ error: 'Bio must be text.' })
    }
    bio = body.bio.trim()
    if (bio.length > 280) {
      return response.status(400).json({ error: 'Bio must be 280 characters or fewer.' })
    }
  }

  const result = await pool.query(
    `UPDATE users
     SET display_name = $2, bio = $3
     WHERE id = $1::bigint
     RETURNING id::text, username, display_name, bio, profile_image_path`,
    [request.user.id, displayName, bio],
  )
  if (!result.rowCount) return response.status(404).json({ error: 'Your account is no longer available.' })
  const profile = await broadcastProfileUpdate(result.rows[0])
  return response.json({ profile })
})

app.post(
  '/api/users/me/profile-picture',
  authenticate,
  profileUpdateRateLimit,
  mediaUploadConcurrencyLimit,
  parseAvatarUpload,
  withUploadConcurrencySlot(
    (request, response, next) => mediaController.uploadProfilePicture(request, response, next),
  ),
)

app.delete(
  '/api/users/me/profile-picture',
  authenticate,
  profileUpdateRateLimit,
  async (request, response) => {
    const update = await updateProfilePicture(request.user.id, null)
    if (!update) return response.status(404).json({ error: 'Your account is no longer available.' })
    const profile = await broadcastProfileUpdate(update.row)
    if (!update.previousPublicId) {
      await removeAvatarFile(update.previousImageKey)
    }
    return response.json({ profile })
  },
)

app.get(
  '/api/users/:userId/profile-picture/:imageKey',
  authenticate,
  async (request, response) => {
    const { userId, imageKey } = request.params
    if (!validId(userId) || !validImageKey(imageKey)) {
      return response.status(404).json({ error: 'Profile picture not found.' })
    }

    const result = await pool.query(
      `SELECT profile_image_path, profile_image_public_id,
              profile_image_version
       FROM users WHERE id = $1::bigint`,
      [userId],
    )
    const profileImage = result.rows[0]
    if (profileImage?.profile_image_path !== imageKey) {
      return response.status(404).json({ error: 'Profile picture not found.' })
    }

    if (profileImage.profile_image_public_id) {
      try {
        return await mediaController.streamCloudinaryImage(response, {
          publicId: profileImage.profile_image_public_id,
          version: profileImage.profile_image_version,
          mimeType: imageKey.endsWith('.jpg')
            ? 'image/jpeg'
            : imageKey.endsWith('.png')
              ? 'image/png'
              : 'image/webp',
        })
      } catch (error) {
        console.error('Unable to retrieve profile picture from Cloudinary:', error.message)
        if (response.headersSent) return response.destroy(error)
        return response.status(502).json({ error: 'Profile picture is temporarily unavailable.' })
      }
    }

    let imageBuffer
    try {
      imageBuffer = await readFile(join(avatarDirectory, imageKey))
    } catch (error) {
      if (error.code === 'ENOENT') {
        return response.status(404).json({ error: 'Profile picture not found.' })
      }
      throw error
    }

    const contentType = imageKey.endsWith('.jpg')
      ? 'image/jpeg'
      : imageKey.endsWith('.png')
        ? 'image/png'
        : 'image/webp'
    response
      .set('Cache-Control', 'private, max-age=3600')
      .set('X-Content-Type-Options', 'nosniff')
      .type(contentType)
      .send(imageBuffer)
  },
)

app.get('/api/users', authenticate, async (request, response) => {
  const result = await pool.query(
    `SELECT u.id::text, u.username, u.display_name, u.bio, u.profile_image_path,
            c.id::text AS conversation_id
     FROM users u
     LEFT JOIN conversations c
       ON (c.user_one_id = LEAST(u.id, $1::bigint)
           AND c.user_two_id = GREATEST(u.id, $1::bigint))
     WHERE u.id <> $1::bigint
     ORDER BY LOWER(u.username)`,
    [request.user.id],
  )
  response.json({
    users: result.rows.map((user) => ({
      ...mapProfile(user),
      online: onlineUsers.has(user.id),
      conversationId: user.conversation_id,
    })),
  })
})

app.get('/api/groups', authenticate, messagingRateLimit, async (request, response) => {
  const result = await pool.query(
    `SELECT g.id::text, g.name, g.picture_path, g.created_by::text,
            g.created_at, g.updated_at, membership.role,
            (SELECT COUNT(*)::text FROM group_members active_member
             WHERE active_member.group_id = g.id AND active_member.left_at IS NULL) AS member_count,
            latest.content AS last_message, latest.created_at AS last_message_at
     FROM group_conversations g
     JOIN group_members membership
       ON membership.group_id = g.id
      AND membership.user_id = $1::bigint
      AND membership.left_at IS NULL
     LEFT JOIN LATERAL (
       SELECT CASE
                WHEN message.message_type = 'deleted' THEN 'Message deleted'
                ELSE COALESCE(
                  message.content,
                  CASE message.message_type
                    WHEN 'image' THEN 'Image'
                    WHEN 'video' THEN 'Video'
                    WHEN 'file' THEN attachment.file_name
                    ELSE ''
                  END
                )
              END AS content,
              message.created_at
       FROM group_messages message
       LEFT JOIN message_attachments attachment
         ON attachment.group_message_id = message.id
       WHERE message.group_id = g.id
         AND message.created_at >= membership.joined_at
         AND NOT EXISTS (
           SELECT 1 FROM message_user_deletions hidden
           WHERE hidden.group_message_id = message.id
             AND hidden.user_id = $1::bigint
         )
       ORDER BY message.id DESC
       LIMIT 1
     ) latest ON TRUE
     ORDER BY COALESCE(latest.created_at, g.updated_at) DESC`,
    [request.user.id],
  )
  return response.json({ groups: result.rows.map(mapGroupSummary) })
})

app.post('/api/groups', authenticate, messagingRateLimit, async (request, response) => {
  const name = typeof request.body?.name === 'string' ? request.body.name.trim() : ''
  const suppliedMemberIds = request.body?.memberIds
  if (!name || name.length > 80) {
    return response.status(400).json({ error: 'Group name must contain 1–80 characters.' })
  }
  if (
    !Array.isArray(suppliedMemberIds)
    || suppliedMemberIds.length > 500
    || !suppliedMemberIds.every(validId)
  ) {
    return response.status(400).json({ error: 'Choose valid users to add to the group.' })
  }

  const memberIds = [...new Set(suppliedMemberIds)]
    .filter((memberId) => memberId !== request.user.id)
  if (memberIds.length < 2) {
    return response.status(400).json({ error: 'Choose at least two other members for a group.' })
  }
  const existingUsers = await pool.query(
    'SELECT id::text FROM users WHERE id = ANY($1::bigint[])',
    [memberIds],
  )
  if (existingUsers.rowCount !== memberIds.length) {
    return response.status(400).json({ error: 'One or more selected users no longer exist.' })
  }

  const client = await pool.connect()
  let group
  try {
    await client.query('BEGIN')
    const created = await client.query(
      `INSERT INTO group_conversations (name, created_by)
       VALUES ($1, $2::bigint)
       RETURNING id::text, name, picture_path, created_by::text, created_at, updated_at`,
      [name, request.user.id],
    )
    group = created.rows[0]
    await client.query(
      `INSERT INTO group_members (group_id, user_id, role, added_by, joined_at)
       VALUES ($1::bigint, $2::bigint, 'admin', $2::bigint, clock_timestamp())`,
      [group.id, request.user.id],
    )
    await client.query(
      `INSERT INTO group_members (group_id, user_id, role, added_by, joined_at)
       SELECT $1::bigint, selected.user_id, 'member', $2::bigint, clock_timestamp()
       FROM unnest($3::bigint[]) AS selected(user_id)`,
      [group.id, request.user.id, memberIds],
    )
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }

  const summary = mapGroupSummary({
    ...group,
    role: 'admin',
    member_count: memberIds.length + 1,
  })
  for (const memberId of [request.user.id, ...memberIds]) {
    io.to(`user:${memberId}`).emit('group:added', { groupId: group.id })
  }
  return response.status(201).json({ group: summary })
})

app.get(
  '/api/groups/:groupId',
  authenticate,
  messagingRateLimit,
  requireGroupMember(),
  async (request, response) => {
    const after = request.query.after || ''
    const limit = request.query.limit === undefined ? 50 : Number(request.query.limit)
    if (
      (after && !validId(after))
      || !Number.isInteger(limit)
      || limit < 1
      || limit > 100
    ) {
      return response.status(400).json({ error: 'Invalid group member page.' })
    }
    const [countResult, memberResult] = await Promise.all([
      pool.query(
        `SELECT COUNT(*)::text AS member_count
         FROM group_members
         WHERE group_id = $1::bigint AND left_at IS NULL`,
        [request.group.id],
      ),
      pool.query(
        `SELECT member.user_id::text AS id, member.role, member.joined_at,
                account.username, account.display_name, account.profile_image_path
         FROM group_members member
         JOIN users account ON account.id = member.user_id
         WHERE member.group_id = $1::bigint
           AND member.left_at IS NULL
           AND ($2::bigint IS NULL OR member.user_id > $2::bigint)
         ORDER BY member.user_id
         LIMIT $3`,
        [request.group.id, after || null, limit + 1],
      ),
    ])
    const group = mapGroupSummary({
      ...request.group,
      member_count: countResult.rows[0].member_count,
    })
    const members = memberResult.rows.slice(0, limit).map((member) => ({
      id: member.id,
      username: member.username,
      displayName: member.display_name || member.username,
      profilePictureUrl: member.profile_image_path
        ? `/users/${member.id}/profile-picture/${member.profile_image_path}`
        : null,
      role: member.role,
      joinedAt: member.joined_at,
    }))
    return response.json({
      group,
      members,
      nextCursor: memberResult.rows.length > limit
        ? memberResult.rows[limit - 1].id
        : null,
    })
  },
)

app.get(
  '/api/groups/:groupId/messages',
  authenticate,
  messagingRateLimit,
  requireGroupMember(),
  async (request, response) => {
    const limit = parseMessageLimit(request.query.limit)
    const beforeProvided = request.query.before !== undefined
    const aroundId = request.query.around
    const before = beforeProvided ? decodeMessageCursor(request.query.before) : null
    if (
      limit === null
      || (beforeProvided && !before)
      || (aroundId !== undefined && !validId(aroundId))
      || (before && aroundId !== undefined)
    ) {
      return response.status(400).json({ error: 'Invalid message history page.' })
    }

    let cursor = before
    let cursorOperator = '<'
    if (aroundId !== undefined) {
      const target = await pool.query(
        `SELECT message.id::text,
                to_char(message.created_at AT TIME ZONE 'UTC',
                  'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
         FROM group_messages message
         WHERE message.id = $1::bigint
           AND message.group_id = $2::bigint
           AND message.created_at >= $3
           AND message.deleted_for_everyone_at IS NULL
           AND message.message_type <> 'deleted'
           AND NOT EXISTS (
             SELECT 1 FROM message_user_deletions hidden
             WHERE hidden.group_message_id = message.id
               AND hidden.user_id = $4::bigint
           )`,
        [aroundId, request.group.id, request.group.joined_at, request.user.id],
      )
      if (!target.rowCount) {
        return response.status(404).json({ error: 'Message not found.' })
      }
      cursor = target.rows[0]
      cursorOperator = '<='
    }

    const values = [request.group.id, request.user.id]
    let cursorClause = ''
    if (cursor) {
      values.push(cursor.createdAt || cursor.cursor_created_at, cursor.id)
      cursorClause = `AND (message.created_at, message.id) ${cursorOperator} ($3::timestamptz, $4::bigint)`
    }
    values.push(limit + 1)
    const limitPlaceholder = `$${values.length}`
    const result = await pool.query(
      `SELECT message.id::text, message.group_id::text, message.sender_id::text,
              sender.username AS sender_username, sender.display_name AS sender_display_name,
              sender.profile_image_path AS sender_profile_image_path,
              message.content, message.message_type, message.created_at,
              to_char(message.created_at AT TIME ZONE 'UTC',
                'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
              message.edited_at, message.deleted_for_everyone_at,
              attachment.id::text AS attachment_id,
              attachment.file_name AS attachment_file_name,
              attachment.mime_type AS attachment_mime_type,
              attachment.size_bytes::text AS attachment_size_bytes,
              COALESCE((
                SELECT json_agg(
                  json_build_object(
                    'emoji', grouped.emoji,
                    'count', grouped.reaction_count,
                    'users', grouped.users
                  ) ORDER BY grouped.emoji
                )
                FROM (
                  SELECT reaction.emoji, COUNT(*)::int AS reaction_count,
                         json_agg(
                           json_build_object(
                             'id', reactor.id::text,
                             'username', reactor.username,
                             'displayName', COALESCE(reactor.display_name, reactor.username)
                           ) ORDER BY LOWER(reactor.username)
                         ) AS users
                  FROM message_reactions reaction
                  JOIN users reactor ON reactor.id = reaction.user_id
                  WHERE reaction.group_message_id = message.id
                  GROUP BY reaction.emoji
                ) grouped
              ), '[]'::json) AS reactions,
              my_receipt.delivered_at AS recipient_delivered_at,
              my_receipt.read_at AS recipient_read_at,
              counts.delivered_count, counts.read_count, counts.recipient_count
       FROM group_messages message
       JOIN users sender ON sender.id = message.sender_id
       JOIN group_members membership
         ON membership.group_id = message.group_id
        AND membership.user_id = $2::bigint
        AND membership.left_at IS NULL
       LEFT JOIN group_message_receipts my_receipt
         ON my_receipt.message_id = message.id
        AND my_receipt.recipient_id = $2::bigint
       LEFT JOIN message_attachments attachment
         ON attachment.group_message_id = message.id
       CROSS JOIN LATERAL (
         SELECT (COUNT(*) FILTER (WHERE receipt.delivered_at IS NOT NULL))::text
                  AS delivered_count,
                (COUNT(*) FILTER (WHERE receipt.read_at IS NOT NULL))::text AS read_count,
                COUNT(*)::text AS recipient_count
         FROM group_message_receipts receipt
         WHERE receipt.message_id = message.id
       ) counts
       WHERE message.group_id = $1::bigint
         AND message.created_at >= membership.joined_at
         ${cursorClause}
         AND NOT EXISTS (
           SELECT 1 FROM message_user_deletions hidden
           WHERE hidden.group_message_id = message.id
             AND hidden.user_id = $2::bigint
         )
       ORDER BY message.created_at DESC, message.id DESC
       LIMIT ${limitPlaceholder}`,
      values,
    )
    const hasMore = result.rows.length > limit
    const pageRows = result.rows.slice(0, limit)
    return response.json({
      messages: pageRows.reverse().map(mapGroupMessage),
      hasMore,
      nextCursor: hasMore ? encodeMessageCursor(pageRows[0]) : null,
    })
  },
)

app.post(
  '/api/groups/:groupId/attachments',
  authenticate,
  messagingRateLimit,
  attachmentRateLimit,
  requireGroupMember(),
  mediaUploadConcurrencyLimit,
  parseAttachmentUpload,
  withUploadConcurrencySlot(
    (request, response, next) => handleAttachmentUpload(request, response, true, next),
  ),
)

app.post(
  '/api/groups/:groupId/members',
  authenticate,
  messagingRateLimit,
  requireGroupMember(true),
  async (request, response) => {
    const suppliedMemberIds = request.body?.memberIds
    if (
      !Array.isArray(suppliedMemberIds)
      || suppliedMemberIds.length < 1
      || suppliedMemberIds.length > 500
      || !suppliedMemberIds.every(validId)
    ) {
      return response.status(400).json({ error: 'Choose valid users to add to the group.' })
    }
    const memberIds = [...new Set(suppliedMemberIds)]
    if (memberIds.includes(request.user.id)) {
      return response.status(400).json({ error: 'You are already a group member.' })
    }

    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const authorization = await lockGroupAdmin(
        client,
        request.group.id,
        request.user.id,
      )
      if (!authorization.ok) {
        await client.query('ROLLBACK')
        const status = authorization.error === 'forbidden' ? 403 : 404
        return response.status(status).json({
          error: status === 403
            ? 'Only group admins can make this change.'
            : 'Group not found.',
        })
      }

      const existingUsers = await client.query(
        'SELECT id::text FROM users WHERE id = ANY($1::bigint[])',
        [memberIds],
      )
      if (existingUsers.rowCount !== memberIds.length) {
        await client.query('ROLLBACK')
        return response.status(400).json({ error: 'One or more selected users no longer exist.' })
      }
      const existingMembers = await client.query(
        `SELECT user_id::text FROM group_members
         WHERE group_id = $1::bigint
           AND user_id = ANY($2::bigint[])
           AND left_at IS NULL`,
        [request.group.id, memberIds],
      )
      if (existingMembers.rowCount) {
        await client.query('ROLLBACK')
        return response.status(409).json({ error: 'One or more users already belong to this group.' })
      }
      await client.query(
        `INSERT INTO group_members (group_id, user_id, role, added_by, joined_at)
         SELECT $1::bigint, selected.user_id, 'member', $2::bigint, clock_timestamp()
         FROM unnest($3::bigint[]) AS selected(user_id)`,
        [request.group.id, request.user.id, memberIds],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }

    const addedMembers = await pool.query(
      `SELECT id::text, username, display_name, profile_image_path
       FROM users WHERE id = ANY($1::bigint[])`,
      [memberIds],
    )
    const members = addedMembers.rows.map((member) => ({
      id: member.id,
      username: member.username,
      displayName: member.display_name || member.username,
      profilePictureUrl: member.profile_image_path
        ? `/users/${member.id}/profile-picture/${member.profile_image_path}`
        : null,
    }))
    const groupRoom = `group:${request.group.id}`
    const addedMemberSet = new Set(memberIds)
    for (const socket of io.sockets.sockets.values()) {
      if (addedMemberSet.has(socket.data.user?.id)) socket.join(groupRoom)
    }
    for (const memberId of memberIds) {
      io.to(`user:${memberId}`).emit('group:added', { groupId: request.group.id })
    }
    io.to(groupRoom).emit('group:member-added', {
      groupId: request.group.id,
      members,
    })
    return response.json({ members })
  },
)

app.delete(
  '/api/groups/:groupId/members/:memberId',
  authenticate,
  messagingRateLimit,
  requireGroupMember(true),
  async (request, response) => {
    const { memberId } = request.params
    if (!validId(memberId)) {
      return response.status(400).json({ error: 'Invalid group member.' })
    }
    if (memberId === request.user.id) {
      return response.status(400).json({ error: 'Use leave group to remove yourself.' })
    }

    const client = await pool.connect()
    let removedRole
    try {
      await client.query('BEGIN')
      const authorization = await lockGroupAdmin(
        client,
        request.group.id,
        request.user.id,
      )
      if (!authorization.ok) {
        await client.query('ROLLBACK')
        const status = authorization.error === 'forbidden' ? 403 : 404
        return response.status(status).json({
          error: status === 403
            ? 'Only group admins can make this change.'
            : 'Group not found.',
        })
      }
      const target = await client.query(
        `SELECT role FROM group_members
         WHERE group_id = $1::bigint AND user_id = $2::bigint AND left_at IS NULL
         FOR UPDATE`,
        [request.group.id, memberId],
      )
      if (!target.rowCount) {
        await client.query('ROLLBACK')
        return response.status(404).json({ error: 'Active group member not found.' })
      }
      removedRole = target.rows[0].role
      if (removedRole === 'admin') {
        const admins = await client.query(
          `SELECT COUNT(*)::int AS count FROM group_members
           WHERE group_id = $1::bigint AND role = 'admin' AND left_at IS NULL`,
          [request.group.id],
        )
        if (admins.rows[0].count <= 1) {
          await client.query('ROLLBACK')
          return response.status(409).json({ error: 'The last admin must leave or appoint another admin.' })
        }
      }
      await client.query(
        `UPDATE group_members SET left_at = NOW()
         WHERE group_id = $1::bigint AND user_id = $2::bigint AND left_at IS NULL`,
        [request.group.id, memberId],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }

    stopGroupTypingForUser(request.group.id, memberId)
    io.in(`user:${memberId}`).socketsLeave(`group:${request.group.id}`)
    io.to(`user:${memberId}`).emit('group:removed', { groupId: request.group.id })
    io.to(`group:${request.group.id}`).emit('group:member-removed', {
      groupId: request.group.id,
      memberId,
    })
    return response.json({ ok: true })
  },
)

app.post(
  '/api/groups/:groupId/leave',
  authenticate,
  messagingRateLimit,
  requireGroupMember(),
  async (request, response) => {
    const client = await pool.connect()
    let wasAdmin = false
    let promotedAdminId = null
    try {
      await client.query('BEGIN')
      const groupResult = await client.query(
        'SELECT id FROM group_conversations WHERE id = $1::bigint FOR UPDATE',
        [request.group.id],
      )
      const membership = await client.query(
        `SELECT role FROM group_members
         WHERE group_id = $1::bigint AND user_id = $2::bigint AND left_at IS NULL
         FOR UPDATE`,
        [request.group.id, request.user.id],
      )
      if (!groupResult.rowCount || !membership.rowCount) {
        await client.query('ROLLBACK')
        return response.status(404).json({ error: 'Group not found.' })
      }
      wasAdmin = membership.rows[0].role === 'admin'
      await client.query(
        `UPDATE group_members SET left_at = NOW()
         WHERE group_id = $1::bigint AND user_id = $2::bigint AND left_at IS NULL`,
        [request.group.id, request.user.id],
      )
      if (wasAdmin) {
        const remainingAdmin = await client.query(
          `SELECT user_id::text FROM group_members
           WHERE group_id = $1::bigint AND role = 'admin' AND left_at IS NULL
           ORDER BY joined_at, user_id
           LIMIT 1
           FOR UPDATE`,
          [request.group.id],
        )
        if (!remainingAdmin.rowCount) {
          const nextAdmin = await client.query(
            `SELECT user_id::text FROM group_members
             WHERE group_id = $1::bigint AND left_at IS NULL
             ORDER BY joined_at, user_id
             LIMIT 1
             FOR UPDATE`,
            [request.group.id],
          )
          if (nextAdmin.rowCount) {
            promotedAdminId = nextAdmin.rows[0].user_id
          }
        }
        if (promotedAdminId) {
          await client.query(
            `UPDATE group_members SET role = 'admin'
             WHERE group_id = $1::bigint AND user_id = $2::bigint AND left_at IS NULL`,
            [request.group.id, promotedAdminId],
          )
        }
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }

    stopGroupTypingForUser(request.group.id, request.user.id)
    io.in(`user:${request.user.id}`).socketsLeave(`group:${request.group.id}`)
    io.to(`user:${request.user.id}`).emit('group:left', { groupId: request.group.id })
    io.to(`group:${request.group.id}`).emit('group:member-removed', {
      groupId: request.group.id,
      memberId: request.user.id,
    })
    if (promotedAdminId) {
      io.to(`group:${request.group.id}`).emit('group:admin-updated', {
        groupId: request.group.id,
        adminId: promotedAdminId,
      })
    }
    return response.json({ ok: true, wasAdmin, promotedAdminId })
  },
)

app.patch(
  '/api/groups/:groupId',
  authenticate,
  messagingRateLimit,
  requireGroupMember(true),
  async (request, response) => {
    const name = typeof request.body?.name === 'string' ? request.body.name.trim() : ''
    if (!name || name.length > 80) {
      return response.status(400).json({ error: 'Group name must contain 1–80 characters.' })
    }
    const client = await pool.connect()
    let updated
    try {
      await client.query('BEGIN')
      const authorization = await lockGroupAdmin(client, request.group.id, request.user.id)
      if (!authorization.ok) {
        await client.query('ROLLBACK')
        const status = authorization.error === 'forbidden' ? 403 : 404
        return response.status(status).json({
          error: status === 403
            ? 'Only group admins can make this change.'
            : 'Group not found.',
        })
      }
      const result = await client.query(
        `UPDATE group_conversations
         SET name = $2, updated_at = NOW()
         WHERE id = $1::bigint
         RETURNING id::text, name, picture_path, created_by::text, created_at, updated_at`,
        [request.group.id, name],
      )
      updated = result.rows[0]
      const memberCount = await client.query(
        `SELECT COUNT(*)::text AS member_count FROM group_members
         WHERE group_id = $1::bigint AND left_at IS NULL`,
        [request.group.id],
      )
      updated.member_count = memberCount.rows[0].member_count
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    io.to(`group:${request.group.id}`).emit('group:updated', {
      groupId: request.group.id,
      name: updated.name,
      pictureUrl: groupPictureUrl(updated),
      updatedAt: updated.updated_at,
    })
    return response.json({ group: { ...mapGroupSummary(updated), role: request.group.role } })
  },
)

app.post(
  '/api/groups/:groupId/picture',
  authenticate,
  profileUpdateRateLimit,
  requireGroupMember(true),
  mediaUploadConcurrencyLimit,
  parseGroupPictureUpload,
  withUploadConcurrencySlot(async (request, response) => {
    if (!request.file) {
      return response.status(400).json({ error: 'Choose a group picture to upload.' })
    }
    const mimeType = getAvatarMimeType(request.file.buffer)
    if (mimeType !== request.file.mimetype) {
      return response.status(400).json({ error: 'The uploaded file is not a supported image.' })
    }
    const extension = mimeType === 'image/jpeg'
      ? 'jpg'
      : mimeType === 'image/png'
        ? 'png'
        : 'webp'
    const imageKey = `${randomUUID()}.${extension}`
    await mkdir(groupPictureDirectory, { recursive: true })
    await writeFile(join(groupPictureDirectory, imageKey), request.file.buffer, { flag: 'wx' })

    let update
    try {
      update = await updateGroupPicture(request.group.id, request.user.id, imageKey)
    } catch (error) {
      try {
        await removeGroupPictureFile(imageKey)
      } catch (cleanupError) {
        console.error('Unable to remove an unreferenced group picture:', cleanupError.message)
      }
      throw error
    }
    if (!update || update.error) {
      await removeGroupPictureFile(imageKey)
      const status = update?.error === 'forbidden' ? 403 : 404
      return response.status(status).json({
        error: status === 403
          ? 'Only group admins can make this change.'
          : 'Group not found.',
      })
    }
    await removeGroupPictureFile(update.previousImageKey)
    const group = mapGroupSummary({ ...update.row, role: request.group.role })
    io.to(`group:${request.group.id}`).emit('group:updated', {
      groupId: request.group.id,
      name: group.name,
      pictureUrl: group.pictureUrl,
      updatedAt: group.updatedAt,
    })
    return response.json({ group })
  }),
)

app.delete(
  '/api/groups/:groupId/picture',
  authenticate,
  profileUpdateRateLimit,
  requireGroupMember(true),
  async (request, response) => {
    const update = await updateGroupPicture(request.group.id, request.user.id, null)
    if (!update || update.error) {
      const status = update?.error === 'forbidden' ? 403 : 404
      return response.status(status).json({
        error: status === 403
          ? 'Only group admins can make this change.'
          : 'Group not found.',
      })
    }
    await removeGroupPictureFile(update.previousImageKey)
    const group = mapGroupSummary({ ...update.row, role: request.group.role })
    io.to(`group:${request.group.id}`).emit('group:updated', {
      groupId: request.group.id,
      name: group.name,
      pictureUrl: group.pictureUrl,
      updatedAt: group.updatedAt,
    })
    return response.json({ group })
  },
)

app.get(
  '/api/groups/:groupId/picture/:imageKey',
  authenticate,
  requireGroupMember(),
  async (request, response) => {
    const { imageKey } = request.params
    if (!validImageKey(imageKey) || request.group.picture_path !== imageKey) {
      return response.status(404).json({ error: 'Group picture not found.' })
    }
    let image
    try {
      image = await readFile(join(groupPictureDirectory, imageKey))
    } catch (error) {
      if (error.code === 'ENOENT') {
        return response.status(404).json({ error: 'Group picture not found.' })
      }
      throw error
    }
    const contentType = imageKey.endsWith('.jpg')
      ? 'image/jpeg'
      : imageKey.endsWith('.png')
        ? 'image/png'
        : 'image/webp'
    response
      .set('Cache-Control', 'private, max-age=3600')
      .set('X-Content-Type-Options', 'nosniff')
      .type(contentType)
      .send(image)
  },
)

app.get('/api/conversations', authenticate, async (request, response) => {
  const result = await pool.query(
    `SELECT c.id::text,
            other.id::text AS participant_id,
            other.username AS participant_username,
            other.display_name AS participant_display_name,
            other.bio AS participant_bio,
            other.profile_image_path AS participant_profile_image_path,
            latest.content AS last_message,
            latest.created_at AS last_message_at
     FROM conversations c
     JOIN users other
       ON other.id = CASE
         WHEN c.user_one_id = $1::bigint THEN c.user_two_id
         ELSE c.user_one_id
       END
     LEFT JOIN LATERAL (
       SELECT CASE
                WHEN message.message_type = 'deleted' THEN 'Message deleted'
                ELSE COALESCE(
                  message.content,
                  CASE message.message_type
                    WHEN 'image' THEN 'Image'
                    WHEN 'video' THEN 'Video'
                    WHEN 'file' THEN attachment.file_name
                    ELSE ''
                  END
                )
              END AS content,
              message.created_at
       FROM messages message
       LEFT JOIN message_attachments attachment ON attachment.message_id = message.id
       WHERE message.conversation_id = c.id
         AND NOT EXISTS (
           SELECT 1 FROM message_user_deletions hidden
           WHERE hidden.message_id = message.id
             AND hidden.user_id = $1::bigint
         )
       ORDER BY message.id DESC
       LIMIT 1
     ) latest ON TRUE
     WHERE c.user_one_id = $1::bigint OR c.user_two_id = $1::bigint
     ORDER BY COALESCE(latest.created_at, c.created_at) DESC`,
    [request.user.id],
  )
  response.json({
    conversations: result.rows.map((conversation) => ({
      id: conversation.id,
      participantId: conversation.participant_id,
      participantUsername: conversation.participant_username,
      participantDisplayName: conversation.participant_display_name
        || conversation.participant_username,
      participantBio: conversation.participant_bio || '',
      participantProfilePictureUrl: conversation.participant_profile_image_path
        ? `/users/${conversation.participant_id}/profile-picture/${conversation.participant_profile_image_path}`
        : null,
      online: onlineUsers.has(conversation.participant_id),
      lastMessage: conversation.last_message,
      lastMessageAt: conversation.last_message_at,
    })),
  })
})

app.post('/api/conversations', authenticate, messagingRateLimit, async (request, response) => {
  const participantId = request.body?.participantId
  if (!validId(participantId) || participantId === request.user.id) {
    return response.status(400).json({ error: 'Choose a valid registered user.' })
  }

  const participant = await pool.query(
    'SELECT id FROM users WHERE id = $1::bigint',
    [participantId],
  )
  if (!participant.rowCount) {
    return response.status(404).json({ error: 'That user does not exist.' })
  }

  const inserted = await pool.query(
    `INSERT INTO conversations (user_one_id, user_two_id)
     VALUES (LEAST($1::bigint, $2::bigint), GREATEST($1::bigint, $2::bigint))
     ON CONFLICT (user_one_id, user_two_id) DO NOTHING
     RETURNING id::text`,
    [request.user.id, participantId],
  )
  const conversation = inserted.rows[0] || (await pool.query(
    `SELECT id::text FROM conversations
     WHERE user_one_id = LEAST($1::bigint, $2::bigint)
       AND user_two_id = GREATEST($1::bigint, $2::bigint)`,
    [request.user.id, participantId],
  )).rows[0]

  response.status(inserted.rowCount ? 201 : 200).json({ conversationId: conversation.id })
})

app.get(
  '/api/conversations/:conversationId/messages',
  authenticate,
  messagingRateLimit,
  async (request, response) => {
    const { conversationId } = request.params
    if (!validId(conversationId)) {
      return response.status(400).json({ error: 'Invalid conversation.' })
    }
    const limit = parseMessageLimit(request.query.limit)
    const beforeProvided = request.query.before !== undefined
    const aroundId = request.query.around
    const before = beforeProvided ? decodeMessageCursor(request.query.before) : null
    if (
      limit === null
      || (beforeProvided && !before)
      || (aroundId !== undefined && !validId(aroundId))
      || (before && aroundId !== undefined)
    ) {
      return response.status(400).json({ error: 'Invalid message history page.' })
    }

    const membership = await pool.query(
      `SELECT 1 FROM conversations
       WHERE id = $1::bigint
         AND (user_one_id = $2::bigint OR user_two_id = $2::bigint)`,
      [conversationId, request.user.id],
    )
    if (!membership.rowCount) {
      return response.status(404).json({ error: 'Conversation not found.' })
    }

    let cursor = before
    let cursorOperator = '<'
    if (aroundId !== undefined) {
      const target = await pool.query(
        `SELECT m.id::text,
                to_char(m.created_at AT TIME ZONE 'UTC',
                  'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
         FROM messages m
         WHERE m.id = $1::bigint
           AND m.conversation_id = $2::bigint
           AND m.deleted_for_everyone_at IS NULL
           AND m.message_type <> 'deleted'
           AND NOT EXISTS (
             SELECT 1 FROM message_user_deletions hidden
             WHERE hidden.message_id = m.id
               AND hidden.user_id = $3::bigint
           )`,
        [aroundId, conversationId, request.user.id],
      )
      if (!target.rowCount) {
        return response.status(404).json({ error: 'Message not found.' })
      }
      cursor = target.rows[0]
      cursorOperator = '<='
    }

    const values = [conversationId, request.user.id]
    let cursorClause = ''
    if (cursor) {
      values.push(cursor.createdAt || cursor.cursor_created_at, cursor.id)
      cursorClause = `AND (m.created_at, m.id) ${cursorOperator} ($3::timestamptz, $4::bigint)`
    }
    values.push(limit + 1)
    const limitPlaceholder = `$${values.length}`
    const result = await pool.query(
      `SELECT m.id::text, m.conversation_id::text, m.sender_id::text,
              u.username AS sender_username, u.display_name AS sender_display_name,
              u.profile_image_path AS sender_profile_image_path,
              m.content, m.message_type, m.created_at,
              to_char(m.created_at AT TIME ZONE 'UTC',
                'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
              m.edited_at,
              m.deleted_for_everyone_at,
              attachment.id::text AS attachment_id,
              attachment.file_name AS attachment_file_name,
              attachment.mime_type AS attachment_mime_type,
              attachment.size_bytes::text AS attachment_size_bytes,
              COALESCE((
                SELECT json_agg(
                  json_build_object(
                    'emoji', grouped.emoji,
                    'count', grouped.reaction_count,
                    'users', grouped.users
                  ) ORDER BY grouped.emoji
                )
                FROM (
                  SELECT reaction.emoji, COUNT(*)::int AS reaction_count,
                         json_agg(
                           json_build_object(
                             'id', reactor.id::text,
                             'username', reactor.username,
                             'displayName', COALESCE(reactor.display_name, reactor.username)
                           ) ORDER BY LOWER(reactor.username)
                         ) AS users
                  FROM message_reactions reaction
                  JOIN users reactor ON reactor.id = reaction.user_id
                  WHERE reaction.message_id = m.id
                  GROUP BY reaction.emoji
                ) grouped
              ), '[]'::json) AS reactions,
              m.delivered_at, m.read_at
       FROM messages m
       JOIN users u ON u.id = m.sender_id
       LEFT JOIN message_attachments attachment ON attachment.message_id = m.id
       WHERE m.conversation_id = $1::bigint
         ${cursorClause}
         AND NOT EXISTS (
           SELECT 1 FROM message_user_deletions hidden
           WHERE hidden.message_id = m.id
             AND hidden.user_id = $2::bigint
         )
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT ${limitPlaceholder}`,
      values,
    )
    const hasMore = result.rows.length > limit
    const pageRows = result.rows.slice(0, limit)
    response.json({
      messages: pageRows.reverse().map(mapMessage),
      hasMore,
      nextCursor: hasMore ? encodeMessageCursor(pageRows[0]) : null,
    })
  },
)

app.get('/api/messages/search', authenticate, messagingRateLimit, async (request, response) => {
  const searchTerm = request.query.q
  const conversationId = request.query.conversationId
  const groupId = request.query.groupId
  if (
    typeof searchTerm !== 'string'
    || searchTerm.trim().length < 2
    || searchTerm.trim().length > 200
    || (conversationId !== undefined && !validId(conversationId))
    || (groupId !== undefined && !validId(groupId))
    || (conversationId !== undefined && groupId !== undefined)
  ) {
    return response.status(400).json({ error: 'Enter a search term between 2 and 200 characters.' })
  }

  const result = await pool.query(
    `WITH search_query AS (
       SELECT websearch_to_tsquery('simple', $1) AS tsq
     ),
     matches AS (
       SELECT message.id::text AS message_id,
              message.id AS sort_id,
              'direct'::text AS conversation_type,
              message.conversation_id::text AS conversation_id,
              NULL::text AS group_id,
              message.content,
              message.created_at,
              sender.id::text AS sender_id,
              sender.username AS sender_username,
              COALESCE(sender.display_name, sender.username) AS sender_display_name,
              ts_rank(
                to_tsvector('simple', message.content),
                search_query.tsq
              ) AS rank
       FROM messages message
       JOIN conversations conversation
         ON conversation.id = message.conversation_id
        AND (conversation.user_one_id = $4::bigint OR conversation.user_two_id = $4::bigint)
       JOIN users sender ON sender.id = message.sender_id
       CROSS JOIN search_query
       WHERE numnode(search_query.tsq) > 0
         AND ($2::bigint IS NULL OR message.conversation_id = $2::bigint)
         AND message.message_type = 'text'
         AND message.deleted_for_everyone_at IS NULL
         AND to_tsvector('simple', message.content) @@ search_query.tsq
         AND NOT EXISTS (
           SELECT 1 FROM message_user_deletions hidden
           WHERE hidden.message_id = message.id
             AND hidden.user_id = $4::bigint
         )

       UNION ALL

       SELECT message.id::text AS message_id,
              message.id AS sort_id,
              'group'::text AS conversation_type,
              NULL::text AS conversation_id,
              message.group_id::text AS group_id,
              message.content,
              message.created_at,
              sender.id::text AS sender_id,
              sender.username AS sender_username,
              COALESCE(sender.display_name, sender.username) AS sender_display_name,
              ts_rank(
                to_tsvector('simple', message.content),
                search_query.tsq
              ) AS rank
       FROM group_messages message
       JOIN group_members membership
         ON membership.group_id = message.group_id
        AND membership.user_id = $4::bigint
        AND membership.left_at IS NULL
        AND message.created_at >= membership.joined_at
       JOIN users sender ON sender.id = message.sender_id
       CROSS JOIN search_query
       WHERE numnode(search_query.tsq) > 0
         AND ($3::bigint IS NULL OR message.group_id = $3::bigint)
         AND message.message_type = 'text'
         AND message.deleted_for_everyone_at IS NULL
         AND to_tsvector('simple', message.content) @@ search_query.tsq
         AND NOT EXISTS (
           SELECT 1 FROM message_user_deletions hidden
           WHERE hidden.group_message_id = message.id
             AND hidden.user_id = $4::bigint
         )
     )
     SELECT message_id, sort_id, conversation_type, conversation_id, group_id,
            content, created_at, sender_id, sender_username, sender_display_name
     FROM matches
     ORDER BY rank DESC, created_at DESC, sort_id DESC
     LIMIT 50`,
    [searchTerm.trim(), conversationId || null, groupId || null, request.user.id],
  )

  return response.json({
    results: result.rows.map((row) => ({
      messageId: row.message_id,
      conversationType: row.conversation_type,
      conversationId: row.conversation_id,
      groupId: row.group_id,
      content: row.content,
      createdAt: row.created_at,
      senderId: row.sender_id,
      senderUsername: row.sender_username,
      senderDisplayName: row.sender_display_name,
    })),
  })
})

app.post(
  '/api/conversations/:conversationId/attachments',
  authenticate,
  messagingRateLimit,
  attachmentRateLimit,
  requireConversationMember,
  mediaUploadConcurrencyLimit,
  parseAttachmentUpload,
  withUploadConcurrencySlot(
    (request, response, next) => handleAttachmentUpload(request, response, false, next),
  ),
)

async function listConversationMedia(request, response, isGroup) {
  const category = request.query.category
  const validCategory = typeof category === 'string'
    && Object.prototype.hasOwnProperty.call(attachmentGalleryMimeTypes, category)
  const mimeTypes = validCategory ? attachmentGalleryMimeTypes[category] : null
  const limit = parseMessageLimit(request.query.limit)
  const beforeProvided = request.query.before !== undefined
  const before = beforeProvided ? decodeMessageCursor(request.query.before) : null
  if (!mimeTypes || limit === null || (beforeProvided && !before)) {
    return response.status(400).json({ error: 'Invalid conversation media page.' })
  }

  const conversationId = isGroup ? request.group.id : request.params.conversationId
  const values = [conversationId, request.user.id, mimeTypes]
  let cursorClause = ''
  if (isGroup) {
    values.push(request.group.joined_at)
    if (before) {
      values.push(before.createdAt, before.id)
      cursorClause = `AND (attachment.created_at, attachment.id) < ($5::timestamptz, $6::bigint)`
    }
  } else if (before) {
    values.push(before.createdAt, before.id)
    cursorClause = `AND (attachment.created_at, attachment.id) < ($4::timestamptz, $5::bigint)`
  }
  values.push(limit + 1)
  const limitPlaceholder = `$${values.length}`
  const result = await pool.query(
    isGroup
      ? `SELECT attachment.id::text AS id,
                attachment.file_name,
                attachment.mime_type,
                attachment.size_bytes::text,
                attachment.created_at,
                to_char(attachment.created_at AT TIME ZONE 'UTC',
                  'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
                message.sender_id::text AS sender_id,
                (message.sender_id = $2::bigint
                  AND message.created_at >= clock_timestamp() - INTERVAL '15 minutes')
                  AS can_delete,
                sender.username AS sender_username,
                COALESCE(sender.display_name, sender.username) AS sender_display_name
         FROM message_attachments attachment
         JOIN group_messages message ON message.id = attachment.group_message_id
         JOIN group_members membership
           ON membership.group_id = message.group_id
          AND membership.user_id = $2::bigint
          AND membership.left_at IS NULL
         JOIN users sender ON sender.id = message.sender_id
         WHERE message.group_id = $1::bigint
           AND message.created_at >= $4::timestamptz
           AND attachment.mime_type = ANY($3::text[])
           AND message.deleted_for_everyone_at IS NULL
           AND message.message_type <> 'deleted'
           AND NOT EXISTS (
             SELECT 1 FROM message_user_deletions hidden
             WHERE hidden.group_message_id = message.id
               AND hidden.user_id = $2::bigint
           )
           ${cursorClause}
         ORDER BY attachment.created_at DESC, attachment.id DESC
         LIMIT ${limitPlaceholder}`
      : `SELECT attachment.id::text AS id,
                attachment.file_name,
                attachment.mime_type,
                attachment.size_bytes::text,
                attachment.created_at,
                to_char(attachment.created_at AT TIME ZONE 'UTC',
                  'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
                message.sender_id::text AS sender_id,
                (message.sender_id = $2::bigint
                  AND message.created_at >= clock_timestamp() - INTERVAL '15 minutes')
                  AS can_delete,
                sender.username AS sender_username,
                COALESCE(sender.display_name, sender.username) AS sender_display_name
         FROM message_attachments attachment
         JOIN messages message ON message.id = attachment.message_id
         JOIN conversations conversation
           ON conversation.id = message.conversation_id
          AND (conversation.user_one_id = $2::bigint
            OR conversation.user_two_id = $2::bigint)
         JOIN users sender ON sender.id = message.sender_id
         WHERE message.conversation_id = $1::bigint
           AND attachment.mime_type = ANY($3::text[])
           AND message.deleted_for_everyone_at IS NULL
           AND message.message_type <> 'deleted'
           AND NOT EXISTS (
             SELECT 1 FROM message_user_deletions hidden
             WHERE hidden.message_id = message.id
               AND hidden.user_id = $2::bigint
           )
           ${cursorClause}
         ORDER BY attachment.created_at DESC, attachment.id DESC
         LIMIT ${limitPlaceholder}`,
    values,
  )

  const hasMore = result.rows.length > limit
  const pageRows = result.rows.slice(0, limit)
  return response.json({
    category,
    items: pageRows.map((row) => ({
      id: row.id,
      name: row.file_name,
      mimeType: row.mime_type,
      sizeBytes: Number(row.size_bytes),
      uploadedAt: row.created_at,
      senderId: row.sender_id,
      canDelete: row.can_delete,
      senderUsername: row.sender_username,
      senderDisplayName: row.sender_display_name,
      url: `/attachments/${row.id}`,
    })),
    hasMore,
    nextCursor: hasMore
      ? encodeMessageCursor(pageRows[pageRows.length - 1])
      : null,
  })
}

app.get(
  '/api/conversations/:conversationId/media',
  authenticate,
  messagingRateLimit,
  requireConversationMember,
  (request, response, next) => {
    listConversationMedia(request, response, false).catch(next)
  },
)

app.get(
  '/api/groups/:groupId/media',
  authenticate,
  messagingRateLimit,
  requireGroupMember(),
  (request, response, next) => {
    listConversationMedia(request, response, true).catch(next)
  },
)

app.delete('/api/attachments/:attachmentId', authenticate, messagingRateLimit, async (request, response, next) => {
  const { attachmentId } = request.params
  if (!validId(attachmentId)) {
    return response.status(404).json({ error: 'Attachment not found.' })
  }

  let client
  let deletion
  let isGroup
  let conversationId
  try {
    client = await pool.connect()
    await client.query('BEGIN')
    const attachment = await client.query(
      `SELECT attachment.message_id::text, attachment.group_message_id::text,
              direct_message.conversation_id::text,
              group_message.group_id::text
       FROM message_attachments attachment
       LEFT JOIN messages direct_message ON direct_message.id = attachment.message_id
       LEFT JOIN group_messages group_message
         ON group_message.id = attachment.group_message_id
       WHERE attachment.id = $1::bigint`,
      [attachmentId],
    )
    if (!attachment.rowCount) {
      await client.query('ROLLBACK')
      return response.status(404).json({ error: 'Attachment not found.' })
    }

    const row = attachment.rows[0]
    isGroup = Boolean(row.group_message_id)
    conversationId = isGroup ? row.group_id : row.conversation_id
    const messageId = isGroup ? row.group_message_id : row.message_id
    if (!conversationId || !messageId) {
      await client.query('ROLLBACK')
      return response.status(404).json({ error: 'Attachment not found.' })
    }

    deletion = await deleteMessageForEveryone(client, {
      userId: request.user.id,
      isGroup,
      conversationId,
      messageId,
      attachmentId,
    })
    if (deletion.error) {
      await client.query('ROLLBACK')
      return response.status(deletion.status || 400).json({ error: deletion.error })
    }
    await client.query('COMMIT')
  } catch (error) {
    if (client) await client.query('ROLLBACK')
    return next(error)
  } finally {
    client?.release()
  }

  for (const attachmentKey of deletion.localAttachmentKeys) {
    try {
      await removeAttachmentFile(attachmentKey)
    } catch (error) {
      console.error('Unable to remove deleted message attachment:', error.message)
    }
  }
  const update = {
    ...(isGroup ? { groupId: conversationId } : { conversationId }),
    messageId: deletion.messageId,
    scope: 'everyone',
    deletedAt: deletion.deletedAt,
    deletedById: request.user.id,
    createdAt: deletion.messageCreatedAt,
  }
  const eventName = isGroup
    ? 'group:message:deleted'
    : 'message:deleted'
  for (const recipientId of new Set(deletion.recipientIds)) {
    io.to(`user:${recipientId}`).emit(eventName, update)
  }
  return response.json({ ok: true, message: update })
})

app.get('/api/attachments/:attachmentId', authenticate, async (request, response, next) => {
  const { attachmentId } = request.params
  if (!validId(attachmentId)) {
    return response.status(404).json({ error: 'Attachment not found.' })
  }

  const result = await pool.query(
    `SELECT attachment.storage_key::text, attachment.file_name,
            attachment.mime_type, attachment.cloudinary_public_id,
            attachment.cloudinary_version, attachment.cloudinary_resource_type
     FROM message_attachments attachment
     LEFT JOIN messages direct_message ON direct_message.id = attachment.message_id
     LEFT JOIN conversations direct_conversation
       ON direct_conversation.id = direct_message.conversation_id
     LEFT JOIN group_messages group_message
       ON group_message.id = attachment.group_message_id
     LEFT JOIN group_members active_member
       ON active_member.group_id = group_message.group_id
      AND active_member.user_id = $2::bigint
      AND active_member.left_at IS NULL
      AND group_message.created_at >= active_member.joined_at
     WHERE attachment.id = $1::bigint
       AND (
         (direct_message.id IS NOT NULL
           AND (direct_conversation.user_one_id = $2::bigint
             OR direct_conversation.user_two_id = $2::bigint)
           AND direct_message.deleted_for_everyone_at IS NULL)
         OR (active_member.user_id = $2::bigint
           AND group_message.deleted_for_everyone_at IS NULL)
       )
       AND NOT EXISTS (
         SELECT 1 FROM message_user_deletions hidden
         WHERE hidden.user_id = $2::bigint
           AND (
             hidden.message_id = direct_message.id
             OR hidden.group_message_id = group_message.id
           )
       )`,
    [attachmentId, request.user.id],
  )
  const attachment = result.rows[0]
  if (!attachment || !validAttachmentKey(attachment.storage_key)) {
    return response.status(404).json({ error: 'Attachment not found.' })
  }

  if (attachment.cloudinary_public_id) {
    try {
      return await mediaController.streamCloudinaryAttachment(request, response, {
        publicId: attachment.cloudinary_public_id,
        version: attachment.cloudinary_version,
        mimeType: attachment.mime_type,
        resourceType: attachment.cloudinary_resource_type,
        fileName: attachment.file_name,
      })
    } catch (error) {
      console.error('Unable to retrieve attachment from Cloudinary:', error.message)
      if (response.headersSent) return response.destroy(error)
      return response.status(502).json({ error: 'Attachment is temporarily unavailable.' })
    }
  }

  return response.download(
    join(attachmentDirectory, attachment.storage_key),
    attachment.file_name,
    {
      headers: {
        'Content-Type': attachment.mime_type,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    },
    (error) => {
      if (!error) return
      if (error.code === 'ENOENT' && !response.headersSent) {
        response.status(404).json({ error: 'Attachment not found.' })
        return
      }
      next(error)
    },
  )
})

app.use((error, _request, response, next) => {
  if (response.headersSent) return next(error)
  if (error.type === 'entity.parse.failed') {
    return response.status(400).json({ error: 'Request body must be valid JSON.' })
  }
  if (error.message === 'Origin is not allowed.') {
    return response.status(403).json({ error: 'Origin is not allowed.' })
  }
  console.error('API request failed:', error.message)
  return response.status(500).json({ error: 'Internal server error.' })
})

io.use(async (socket, next) => {
  try {
    const token = readTokenFromCookieHeader(socket.handshake.headers.cookie)
    const payload = verifySocketTicket(socket.handshake.auth?.ticket) || verifyToken(token)
    if (!(await hasActiveSession(payload))) {
      const hasCredential = Boolean(token || socket.handshake.auth?.ticket)
      return next(new Error(hasCredential ? 'Session expired or invalid.' : 'Authentication required.'))
    }

    const result = await pool.query(
      `SELECT id::text, username, display_name, bio, profile_image_path
       FROM users WHERE id = $1`,
      [payload.sub],
    )
    if (!result.rows[0]) return next(new Error('Account not found.'))

    socket.data.user = result.rows[0]
    socket.data.tokenId = payload.jti
    socket.data.tokenExpiresAt = payload.exp * 1000
    return next()
  } catch (error) {
    console.error('Socket authentication failed:', error.message)
    return next(new Error('Unable to authenticate this connection.'))
  }
})

io.on('connection', (socket) => {
  const userId = socket.data.user.id
  const userRoom = `user:${userId}`
  socket.data.typingGroups = new Set()
  let typingConversationId = null
  let typingRecipientId = null
  let typingStartPendingConversationId = null
  let typingStartRequestId = 0
  socket.join(userRoom)

  function stopTyping(conversationId = typingConversationId) {
    if (!conversationId) return
    if (typingStartPendingConversationId === conversationId) {
      typingStartRequestId += 1
      typingStartPendingConversationId = null
    }
    if (typingConversationId !== conversationId) return

    const recipientId = typingRecipientId
    typingConversationId = null
    typingRecipientId = null
    if (recipientId) {
      io.to(`user:${recipientId}`).emit('typing:stop', {
        conversationId,
        userId,
      })
    }
  }

  if (!onlineUsers.has(userId)) {
    onlineUsers.add(userId)
    io.emit('presence:update', { userId, online: true })
  }

  const expiryTimer = setTimeout(
    () => {
      socket.emit('session:expired')
      socket.disconnect(true)
    },
    Math.max(1, socket.data.tokenExpiresAt - Date.now()),
  )
  expiryTimer.unref()

  socket.on('conversation:join', async (payload, acknowledge) => {
    const reply = typeof acknowledge === 'function' ? acknowledge : () => {}
    if (!validId(payload?.conversationId)) {
      return reply({ error: 'Invalid conversation.' })
    }
    try {
      const membership = await pool.query(
        `SELECT 1 FROM conversations
         WHERE id = $1::bigint
           AND (user_one_id = $2::bigint OR user_two_id = $2::bigint)`,
        [payload.conversationId, userId],
      )
      if (!membership.rowCount) return reply({ error: 'Conversation not found.' })

      await socket.join(`conversation:${payload.conversationId}`)
      return reply({ ok: true })
    } catch (error) {
      console.error('Unable to join conversation:', error.message)
      return reply({ error: 'Unable to join this conversation.' })
    }
  })

  socket.on('group:join', async (payload, acknowledge) => {
    const reply = typeof acknowledge === 'function' ? acknowledge : () => {}
    const groupId = payload?.groupId
    if (!validId(groupId)) return reply({ error: 'Invalid group.' })
    let client
    try {
      client = await pool.connect()
      await client.query('BEGIN')
      const membership = await client.query(
        `SELECT group_row.id::text
         FROM group_conversations group_row
         JOIN group_members member
           ON member.group_id = group_row.id
          AND member.user_id = $2::bigint
          AND member.left_at IS NULL
         WHERE group_row.id = $1::bigint
         FOR SHARE OF group_row, member`,
        [groupId, userId],
      )
      if (!membership.rowCount) {
        await client.query('ROLLBACK')
        if (socket.data.typingGroups.has(groupId)
          && removeGroupTypingSocket(groupId, userId, socket)) {
          io.to(`group:${groupId}`).except(userRoom).emit('group:typing:stop', {
            groupId,
            userId,
          })
        }
        await socket.leave(`group:${groupId}`)
        return reply({ error: 'Group not found.' })
      }
      await socket.join(`group:${groupId}`)
      await client.query('COMMIT')
      return reply({ ok: true })
    } catch (error) {
      if (client) await client.query('ROLLBACK')
      await socket.leave(`group:${groupId}`)
      console.error('Unable to join group:', error.message)
      return reply({ error: 'Unable to join this group.' })
    } finally {
      client?.release()
    }
  })

  socket.on('typing:start', async (payload) => {
    const conversationId = payload?.conversationId
    if (
      !validId(conversationId)
      || typingStartPendingConversationId
      || typingConversationId === conversationId
    ) {
      return
    }

    typingStartPendingConversationId = conversationId
    const requestId = ++typingStartRequestId
    try {
      const membership = await pool.query(
        `SELECT user_one_id::text, user_two_id::text
         FROM conversations
         WHERE id = $1::bigint
           AND (user_one_id = $2::bigint OR user_two_id = $2::bigint)`,
        [conversationId, userId],
      )
      if (requestId !== typingStartRequestId || !socket.connected) return
      if (!membership.rowCount) return

      stopTyping()
      const conversation = membership.rows[0]
      typingRecipientId = conversation.user_one_id === userId
        ? conversation.user_two_id
        : conversation.user_one_id
      typingConversationId = conversationId
      io.to(`user:${typingRecipientId}`).emit('typing:start', {
        conversationId,
        userId,
        username: socket.data.user.username,
      })
    } catch (error) {
      console.error('Unable to broadcast typing status:', error.message)
    } finally {
      if (requestId === typingStartRequestId) {
        typingStartPendingConversationId = null
      }
    }
  })

  socket.on('typing:stop', (payload) => {
    const conversationId = payload?.conversationId
    if (!validId(conversationId)) return
    stopTyping(conversationId)
  })

  socket.on('group:typing:start', async (payload) => {
    const groupId = payload?.groupId
    if (
      !validId(groupId)
      || socket.data.typingGroups.has(groupId)
      || !socket.rooms.has(`group:${groupId}`)
    ) {
      return
    }
    let client
    let registered = false
    try {
      client = await pool.connect()
      await client.query('BEGIN')
      const membership = await client.query(
        `SELECT group_row.id
         FROM group_conversations group_row
         JOIN group_members member
           ON member.group_id = group_row.id
          AND member.user_id = $2::bigint
          AND member.left_at IS NULL
         WHERE group_row.id = $1::bigint
         FOR SHARE OF group_row, member`,
        [groupId, userId],
      )
      if (!membership.rowCount || !socket.connected || !socket.rooms.has(`group:${groupId}`)) {
        await client.query('ROLLBACK')
        return
      }
      const isFirstSocket = addGroupTypingSocket(groupId, userId, socket)
      registered = true
      if (isFirstSocket) {
        io.to(`group:${groupId}`).except(userRoom).emit('group:typing:start', {
          groupId,
          userId,
          username: socket.data.user.username,
          displayName: socket.data.user.display_name || socket.data.user.username,
        })
      }
      await client.query('COMMIT')
    } catch (error) {
      if (client) await client.query('ROLLBACK')
      if (registered && removeGroupTypingSocket(groupId, userId, socket)) {
        io.to(`group:${groupId}`).except(userRoom).emit('group:typing:stop', {
          groupId,
          userId,
        })
      }
      console.error('Unable to broadcast group typing status:', error.message)
    } finally {
      client?.release()
    }
  })

  socket.on('group:typing:stop', (payload) => {
    const groupId = payload?.groupId
    if (!validId(groupId) || !socket.data.typingGroups.has(groupId)) return
    if (removeGroupTypingSocket(groupId, userId, socket)) {
      io.to(`group:${groupId}`).except(userRoom).emit('group:typing:stop', {
        groupId,
        userId,
      })
    }
  })

  socket.on('message:send', async (payload, acknowledge) => {
    const reply = typeof acknowledge === 'function' ? acknowledge : () => {}
    const conversationId = payload?.conversationId
    const content = typeof payload?.content === 'string' ? payload.content.trim() : ''
    if (!validId(conversationId) || !content || content.length > 4000) {
      return reply({ error: 'Messages must contain 1–4000 characters.' })
    }
    if (!socket.rooms.has(`conversation:${conversationId}`)) {
      return reply({ error: 'Join this conversation before sending a message.' })
    }

    const now = Date.now()
    const rateWindow = messageRateWindows.get(userId)
    if (rateWindow && now - rateWindow.startedAt < 60_000 && rateWindow.count >= 30) {
      return reply({ error: 'You are sending messages too quickly. Try again shortly.' })
    }
    if (!rateWindow || now - rateWindow.startedAt >= 60_000) {
      messageRateWindows.set(userId, { startedAt: now, count: 1 })
    } else {
      rateWindow.count += 1
    }

    let client
    let message
    let recipientId
    try {
      client = await pool.connect()
      await client.query('BEGIN')
      const membership = await client.query(
        `SELECT user_one_id::text, user_two_id::text
         FROM conversations
         WHERE id = $1::bigint
           AND (user_one_id = $2::bigint OR user_two_id = $2::bigint)
         FOR SHARE`,
        [conversationId, userId],
      )
      if (!membership.rowCount) {
        await client.query('ROLLBACK')
        return reply({ error: 'Conversation not found.' })
      }

      const conversation = membership.rows[0]
      recipientId = conversation.user_one_id === userId
        ? conversation.user_two_id
        : conversation.user_one_id
      const result = await client.query(
        `INSERT INTO messages (conversation_id, sender_id, content)
         VALUES ($1::bigint, $2::bigint, $3)
         RETURNING id::text, conversation_id::text, sender_id::text, content,
                   created_at, delivered_at, read_at`,
        [conversationId, userId, content],
      )
      message = {
        ...mapMessage({
          ...result.rows[0],
          sender_username: socket.data.user.username,
          sender_display_name: socket.data.user.display_name,
          sender_profile_image_path: socket.data.user.profile_image_path,
        }),
        conversationId,
      }
      await client.query('COMMIT')
    } catch (error) {
      if (client) await client.query('ROLLBACK')
      console.error('Unable to save message:', error.message)
      return reply({ error: 'Message could not be saved.' })
    } finally {
      client?.release()
    }

    stopTyping(conversationId)
    io.to(`user:${recipientId}`).emit('message:new', message)
    io.to(userRoom).except(socket.id).emit('message:new', message)
    broadcastUnreadChanged(recipientId, 'direct', conversationId)
    return reply({ message })
  })

  socket.on('group:message:send', async (payload, acknowledge) => {
    const reply = typeof acknowledge === 'function' ? acknowledge : () => {}
    const groupId = payload?.groupId
    const content = typeof payload?.content === 'string' ? payload.content.trim() : ''
    if (!validId(groupId) || !content || content.length > 4000) {
      return reply({ error: 'Messages must contain 1–4000 characters.' })
    }
    if (!socket.rooms.has(`group:${groupId}`)) {
      return reply({ error: 'Join this group before sending a message.' })
    }

    const now = Date.now()
    const rateWindow = messageRateWindows.get(userId)
    if (rateWindow && now - rateWindow.startedAt < 60_000 && rateWindow.count >= 30) {
      return reply({ error: 'You are sending messages too quickly. Try again shortly.' })
    }
    if (!rateWindow || now - rateWindow.startedAt >= 60_000) {
      messageRateWindows.set(userId, { startedAt: now, count: 1 })
    } else {
      rateWindow.count += 1
    }

    let client
    let message
    try {
      client = await pool.connect()
      await client.query('BEGIN')
      const membership = await client.query(
        `SELECT group_row.id
         FROM group_conversations group_row
         JOIN group_members member
           ON member.group_id = group_row.id
          AND member.user_id = $2::bigint
          AND member.left_at IS NULL
         WHERE group_row.id = $1::bigint
         FOR SHARE OF group_row, member`,
        [groupId, userId],
      )
      if (!membership.rowCount) {
        await client.query('ROLLBACK')
        return reply({ error: 'Group not found.' })
      }

      const inserted = await client.query(
        `INSERT INTO group_messages (group_id, sender_id, content, created_at)
         VALUES ($1::bigint, $2::bigint, $3, clock_timestamp())
         RETURNING id::text, group_id::text, sender_id::text, content, created_at`,
        [groupId, userId, content],
      )
      const saved = inserted.rows[0]
      await client.query(
        `INSERT INTO group_message_receipts (message_id, recipient_id)
         SELECT $1::bigint, member.user_id
         FROM group_members member
         WHERE member.group_id = $2::bigint
           AND member.user_id <> $3::bigint
           AND member.left_at IS NULL`,
        [saved.id, groupId, userId],
      )
      const receiptCounts = await client.query(
        `SELECT (COUNT(*) FILTER (WHERE delivered_at IS NOT NULL))::text
                  AS delivered_count,
                (COUNT(*) FILTER (WHERE read_at IS NOT NULL))::text AS read_count,
                COUNT(*)::text AS recipient_count
         FROM group_message_receipts
         WHERE message_id = $1::bigint`,
        [saved.id],
      )
      message = {
        ...mapGroupMessage({
          ...saved,
          sender_username: socket.data.user.username,
          sender_display_name: socket.data.user.display_name,
          sender_profile_image_path: socket.data.user.profile_image_path,
          recipient_delivered_at: null,
          recipient_read_at: null,
          ...receiptCounts.rows[0],
        }),
      }
      await client.query('COMMIT')
    } catch (error) {
      if (client) await client.query('ROLLBACK')
      console.error('Unable to save group message:', error.message)
      return reply({ error: 'Message could not be saved.' })
    } finally {
      client?.release()
    }

    stopGroupTypingForUser(groupId, userId)
    io.to(`group:${groupId}`).except(socket.id).emit('group:message:new', message)
    io.to(`group:${groupId}`).except(userRoom).emit('notifications:unread:changed', {
      conversationType: 'group',
      conversationId: groupId,
    })
    return reply({ message })
  })

  async function loadMessageMutationContext(client, isGroup, conversationId, messageId) {
    return loadMessageMutationContextForUser(
      client,
      isGroup,
      conversationId,
      messageId,
      userId,
    )
  }

  async function handleMessageReaction(payload, acknowledge, isGroup, remove = false) {
    const reply = typeof acknowledge === 'function' ? acknowledge : () => {}
    const conversationId = isGroup ? payload?.groupId : payload?.conversationId
    const messageId = payload?.messageId
    const emoji = payload?.emoji
    const room = `${isGroup ? 'group' : 'conversation'}:${conversationId}`
    if (!validId(conversationId)) return reply({ error: 'Invalid conversation.' })
    if (!validId(messageId)) return reply({ error: 'Invalid message.' })
    if (!remove && (typeof emoji !== 'string' || !allowedReactionEmojis.has(emoji))) {
      return reply({ error: 'Unsupported reaction.' })
    }
    if (!socket.rooms.has(room)) {
      return reply({ error: 'Join this conversation before reacting.' })
    }

    let client
    let recipientIds = []
    let reactions = []
    try {
      client = await pool.connect()
      await client.query('BEGIN')
      const context = await loadMessageMutationContext(client, isGroup, conversationId, messageId)
      if (context.error) {
        await client.query('ROLLBACK')
        return reply({ error: context.error })
      }
      if (context.message.deleted_for_everyone_at) {
        await client.query('ROLLBACK')
        return reply({ error: 'This message has been deleted.' })
      }

      const parentColumn = isGroup ? 'group_message_id' : 'message_id'
      if (remove) {
        await client.query(
          `DELETE FROM message_reactions
           WHERE ${parentColumn} = $1::bigint AND user_id = $2::bigint`,
          [messageId, userId],
        )
      } else {
        await client.query(
          `INSERT INTO message_reactions
             (message_id, group_message_id, user_id, emoji)
           VALUES ($1::bigint, $2::bigint, $3::bigint, $4)
           ON CONFLICT (${parentColumn}, user_id)
             WHERE ${parentColumn} IS NOT NULL
           DO UPDATE SET emoji = EXCLUDED.emoji, updated_at = clock_timestamp()`,
          [isGroup ? null : messageId, isGroup ? messageId : null, userId, emoji],
        )
      }

      const result = await client.query(
        `SELECT reaction.emoji, COUNT(*)::text AS count,
                json_agg(json_build_object(
                  'id', reactor.id::text,
                  'username', reactor.username,
                  'displayName', reactor.display_name
                ) ORDER BY reactor.id) AS users
         FROM message_reactions reaction
         JOIN users reactor ON reactor.id = reaction.user_id
         WHERE reaction.${parentColumn} = $1::bigint
         GROUP BY reaction.emoji
         ORDER BY reaction.emoji`,
        [messageId],
      )
      reactions = mapReactions(result.rows)
      recipientIds = context.recipientIds
      await client.query('COMMIT')
    } catch (error) {
      if (client) await client.query('ROLLBACK')
      console.error('Unable to update message reaction:', error.message)
      return reply({ error: 'Unable to update this reaction.' })
    } finally {
      client?.release()
    }

    const eventName = isGroup ? 'group:message:reactions' : 'message:reactions'
    const update = {
      ...(isGroup ? { groupId: conversationId } : { conversationId }),
      messageId,
      reactions,
    }
    for (const recipientId of new Set(recipientIds)) {
      io.to(`user:${recipientId}`).emit(eventName, update)
      if (deleteForEveryone) {
        broadcastUnreadChanged(recipientId, isGroup ? 'group' : 'direct', conversationId)
      }
    }
    return reply({ ok: true, reactions })
  }

  async function handleMessageEdit(payload, acknowledge, isGroup) {
    const reply = typeof acknowledge === 'function' ? acknowledge : () => {}
    const conversationId = isGroup ? payload?.groupId : payload?.conversationId
    const messageId = payload?.messageId
    const content = typeof payload?.content === 'string' ? payload.content.trim() : ''
    const room = `${isGroup ? 'group' : 'conversation'}:${conversationId}`
    if (
      !validId(conversationId)
      || !validId(messageId)
      || !content
      || content.length > 4000
    ) {
      return reply({ error: 'Edited messages must contain 1–4000 characters.' })
    }
    if (!socket.rooms.has(room)) {
      return reply({ error: 'Join this conversation before editing a message.' })
    }

    let client
    let recipientIds = []
    let update
    try {
      client = await pool.connect()
      await client.query('BEGIN')
      const context = await loadMessageMutationContext(client, isGroup, conversationId, messageId)
      if (context.error) {
        await client.query('ROLLBACK')
        return reply({ error: context.error })
      }
      const message = context.message
      if (message.sender_id !== userId) {
        await client.query('ROLLBACK')
        return reply({ error: 'Only the message sender can edit it.' })
      }
      if (
        message.deleted_for_everyone_at
        || message.message_type !== 'text'
        || !message.content
      ) {
        await client.query('ROLLBACK')
        return reply({ error: 'Only active text messages can be edited.' })
      }
      if (!message.within_action_window) {
        await client.query('ROLLBACK')
        return reply({ error: 'Messages can only be edited within 15 minutes.' })
      }
      if (message.content === content) {
        await client.query('COMMIT')
        return reply({ ok: true, unchanged: true })
      }

      const parentColumn = isGroup ? 'group_message_id' : 'message_id'
      await client.query(
        `INSERT INTO message_edits (${parentColumn}, editor_id, previous_content)
         VALUES ($1::bigint, $2::bigint, $3)`,
        [messageId, userId, message.content],
      )
      const table = isGroup ? 'group_messages' : 'messages'
      const result = await client.query(
        `UPDATE ${table}
         SET content = $3, edited_at = clock_timestamp()
         WHERE id = $1::bigint AND ${isGroup ? 'group_id' : 'conversation_id'} = $2::bigint
         RETURNING id::text, content, edited_at, created_at`,
        [messageId, conversationId, content],
      )
      const saved = result.rows[0]
      update = {
        ...(isGroup ? { groupId: conversationId } : { conversationId }),
        messageId,
        content: saved.content,
        editedAt: saved.edited_at,
        createdAt: saved.created_at,
      }
      recipientIds = context.recipientIds
      await client.query('COMMIT')
    } catch (error) {
      if (client) await client.query('ROLLBACK')
      console.error('Unable to edit message:', error.message)
      return reply({ error: 'Unable to edit this message.' })
    } finally {
      client?.release()
    }

    const eventName = isGroup ? 'group:message:edited' : 'message:edited'
    for (const recipientId of new Set(recipientIds)) {
      io.to(`user:${recipientId}`).emit(eventName, update)
    }
    return reply({ ok: true, message: update })
  }

  async function handleMessageDeletion(payload, acknowledge, isGroup, deleteForEveryone) {
    const reply = typeof acknowledge === 'function' ? acknowledge : () => {}
    const conversationId = isGroup ? payload?.groupId : payload?.conversationId
    const messageId = payload?.messageId
    const room = `${isGroup ? 'group' : 'conversation'}:${conversationId}`
    if (!validId(conversationId) || !validId(messageId)) {
      return reply({ error: 'Invalid message deletion.' })
    }
    if (!socket.rooms.has(room)) {
      return reply({ error: 'Join this conversation before deleting a message.' })
    }

    let client
    let recipientIds = []
    let localAttachmentKeys = []
    let deletedAt = null
    let messageCreatedAt = null
    try {
      client = await pool.connect()
      await client.query('BEGIN')
      if (deleteForEveryone) {
        const deletion = await deleteMessageForEveryone(client, {
          userId,
          isGroup,
          conversationId,
          messageId,
        })
        if (deletion.error) {
          await client.query('ROLLBACK')
          return reply({ error: deletion.error })
        }
        deletedAt = deletion.deletedAt
        messageCreatedAt = deletion.messageCreatedAt
        recipientIds = deletion.recipientIds
        localAttachmentKeys = deletion.localAttachmentKeys
      } else {
        const context = await loadMessageMutationContext(client, isGroup, conversationId, messageId)
        if (context.error) {
          await client.query('ROLLBACK')
          return reply({ error: context.error })
        }
        const message = context.message
        messageCreatedAt = message.created_at
        if (message.sender_id !== userId) {
          await client.query('ROLLBACK')
          return reply({ error: 'Only the message sender can delete it.' })
        }
        if (message.deleted_for_everyone_at) {
          await client.query('ROLLBACK')
          return reply({ error: 'This message has already been deleted.' })
        }

        const parentColumn = isGroup ? 'group_message_id' : 'message_id'
        const hidden = await client.query(
          `INSERT INTO message_user_deletions (${parentColumn}, user_id)
           VALUES ($1::bigint, $2::bigint)
           ON CONFLICT (${parentColumn}, user_id)
             WHERE ${parentColumn} IS NOT NULL
           DO NOTHING
           RETURNING deleted_at`,
          [messageId, userId],
        )
        deletedAt = hidden.rows[0]?.deleted_at || new Date()
        recipientIds = [userId]
      }
      await client.query('COMMIT')
    } catch (error) {
      if (client) await client.query('ROLLBACK')
      console.error('Unable to delete message:', error.message)
      return reply({ error: 'Unable to delete this message.' })
    } finally {
      client?.release()
    }

    if (deleteForEveryone) {
      for (const attachmentKey of localAttachmentKeys) {
        try {
          await removeAttachmentFile(attachmentKey)
        } catch (error) {
          console.error('Unable to remove deleted message attachment:', error.message)
        }
      }
    }
    const update = {
      ...(isGroup ? { groupId: conversationId } : { conversationId }),
      messageId,
      scope: deleteForEveryone ? 'everyone' : 'me',
      deletedAt: deletedAt || new Date().toISOString(),
      deletedById: userId,
      createdAt: messageCreatedAt,
    }
    const eventName = isGroup
      ? 'group:message:deleted'
      : 'message:deleted'
    for (const recipientId of new Set(recipientIds)) {
      io.to(`user:${recipientId}`).emit(eventName, update)
    }
    return reply({ ok: true, message: update })
  }

  socket.on('message:reaction:set', (payload, acknowledge) => {
    handleMessageReaction(payload, acknowledge, false)
  })
  socket.on('message:reaction:remove', (payload, acknowledge) => {
    handleMessageReaction(payload, acknowledge, false, true)
  })
  socket.on('group:message:reaction:set', (payload, acknowledge) => {
    handleMessageReaction(payload, acknowledge, true)
  })
  socket.on('group:message:reaction:remove', (payload, acknowledge) => {
    handleMessageReaction(payload, acknowledge, true, true)
  })
  socket.on('message:edit', (payload, acknowledge) => {
    handleMessageEdit(payload, acknowledge, false)
  })
  socket.on('group:message:edit', (payload, acknowledge) => {
    handleMessageEdit(payload, acknowledge, true)
  })
  socket.on('message:delete:me', (payload, acknowledge) => {
    handleMessageDeletion(payload, acknowledge, false, false)
  })
  socket.on('message:delete:everyone', (payload, acknowledge) => {
    handleMessageDeletion(payload, acknowledge, false, true)
  })
  socket.on('group:message:delete:me', (payload, acknowledge) => {
    handleMessageDeletion(payload, acknowledge, true, false)
  })
  socket.on('group:message:delete:everyone', (payload, acknowledge) => {
    handleMessageDeletion(payload, acknowledge, true, true)
  })

  async function handleGroupReceipt(payload, acknowledge, status) {
    const reply = typeof acknowledge === 'function' ? acknowledge : () => {}
    const groupId = payload?.groupId
    const suppliedIds = payload?.messageIds
    if (
      !validId(groupId)
      || !Array.isArray(suppliedIds)
      || suppliedIds.length === 0
      || suppliedIds.length > 100
      || !suppliedIds.every(validId)
    ) {
      return reply({ error: `Invalid group ${status} receipt.` })
    }
    try {
      const updated = await markGroupReceipts(
        groupId,
        userId,
        [...new Set(suppliedIds)],
        status,
      )
      if (!updated) return reply({ error: 'Group not found.' })
      return reply({ ok: true })
    } catch (error) {
      console.error(`Unable to update group ${status} status:`, error.message)
      return reply({ error: `Unable to update group ${status} status.` })
    }
  }

  socket.on('group:message:delivered', (payload, acknowledge) => {
    handleGroupReceipt(payload, acknowledge, 'delivered')
  })

  socket.on('group:message:read', (payload, acknowledge) => {
    handleGroupReceipt(payload, acknowledge, 'read')
  })

  socket.on('message:delivered', async (payload, acknowledge) => {
    const reply = typeof acknowledge === 'function' ? acknowledge : () => {}
    const conversationId = payload?.conversationId
    const suppliedIds = payload?.messageIds
    if (
      !validId(conversationId)
      || !Array.isArray(suppliedIds)
      || suppliedIds.length === 0
      || suppliedIds.length > 100
      || !suppliedIds.every(validId)
    ) {
      return reply({ error: 'Invalid delivery receipt.' })
    }

    const messageIds = [...new Set(suppliedIds)]
    try {
      const result = await pool.query(
        `UPDATE messages AS m
         SET delivered_at = NOW()
         FROM conversations AS c
         WHERE c.id = $1::bigint
           AND (c.user_one_id = $3::bigint OR c.user_two_id = $3::bigint)
           AND m.conversation_id = c.id
           AND m.id = ANY($2::bigint[])
           AND m.sender_id <> $3::bigint
           AND m.delivered_at IS NULL
         RETURNING m.id::text, m.conversation_id::text, m.sender_id::text,
                   m.delivered_at, m.read_at`,
        [conversationId, messageIds, userId],
      )
      broadcastMessageStatuses(result.rows, 'delivered')
      return reply({ ok: true })
    } catch (error) {
      console.error('Unable to update message delivery status:', error.message)
      return reply({ error: 'Unable to update delivery status.' })
    }
  })

  socket.on('message:read', async (payload, acknowledge) => {
    const reply = typeof acknowledge === 'function' ? acknowledge : () => {}
    const conversationId = payload?.conversationId
    const suppliedIds = payload?.messageIds
    if (
      !validId(conversationId)
      || !Array.isArray(suppliedIds)
      || suppliedIds.length === 0
      || suppliedIds.length > 100
      || !suppliedIds.every(validId)
    ) {
      return reply({ error: 'Invalid read receipt.' })
    }

    const messageIds = [...new Set(suppliedIds)]
    try {
      const result = await pool.query(
        `UPDATE messages AS m
         SET delivered_at = COALESCE(m.delivered_at, NOW()),
             read_at = NOW()
         FROM conversations AS c
         WHERE c.id = $1::bigint
           AND (c.user_one_id = $2::bigint OR c.user_two_id = $2::bigint)
           AND m.conversation_id = c.id
           AND m.sender_id <> $2::bigint
           AND m.id = ANY($3::bigint[])
           AND m.read_at IS NULL
         RETURNING m.id::text, m.conversation_id::text, m.sender_id::text,
                   m.delivered_at, m.read_at`,
        [conversationId, userId, messageIds],
      )
      broadcastMessageStatuses(result.rows, 'read')
      if (result.rowCount) broadcastUnreadChanged(userId, 'direct', conversationId)
      return reply({ ok: true })
    } catch (error) {
      console.error('Unable to update message read status:', error.message)
      return reply({ error: 'Unable to update read status.' })
    }
  })

  socket.on('disconnect', () => {
    typingStartRequestId += 1
    typingStartPendingConversationId = null
    stopTyping()
    for (const groupId of [...socket.data.typingGroups]) {
      if (removeGroupTypingSocket(groupId, userId, socket)) {
        io.to(`group:${groupId}`).except(userRoom).emit('group:typing:stop', {
          groupId,
          userId,
        })
      }
    }
    clearTimeout(expiryTimer)
    const otherConnections = io.sockets.adapter.rooms.get(userRoom)
    if (!otherConnections?.size) {
      onlineUsers.delete(userId)
      io.emit('presence:update', { userId, online: false })
    }
  })
})

async function start() {
  await initializeDatabase()
  cloudinaryCleanupService.start()
  httpServer.listen(port, () => {
    console.log(`Muse chat API listening on port ${port}`)
  })
}

async function stop() {
  await cloudinaryCleanupService.stop()
  io.close()
  await pool.end()
}

process.once('SIGINT', () => {
  stop().finally(() => process.exit(0))
})
process.once('SIGTERM', () => {
  stop().finally(() => process.exit(0))
})

start().catch((error) => {
  console.error('Unable to start the chat API:', error.message)
  process.exitCode = 1
})
