import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { io } from 'socket.io-client'
import './App.css'

const iconPaths = {
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></>,
  plus: <><path d="M12 5v14M5 12h14" /></>,
  group: <><circle cx="9" cy="8" r="3" /><path d="M3 19v-1a6 6 0 0 1 12 0v1M17 11a3 3 0 1 0-1-5.8M18 14a5 5 0 0 1 3 4v1" /></>,
  send: <><path d="m22 2-7 20-4-9-9-4Z" /><path d="M22 2 11 13" /></>,
  paperclip: <><path d="m21.4 11.1-8.5 8.5a5 5 0 0 1-7.1-7.1l9.2-9.2a3.3 3.3 0 0 1 4.7 4.7l-9.2 9.2a1.7 1.7 0 0 1-2.4-2.4l8.5-8.5" /></>,
  back: <><path d="m15 18-6-6 6-6" /></>,
  close: <><path d="m18 6-12 12M6 6l12 12" /></>,
  bell: <><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" /></>,
}

const API_BASE_URL = (
  import.meta.env.DEV ? '/api' : import.meta.env.VITE_API_BASE_URL || '/api'
).replace(/\/+$/, '')
const LEGACY_TOKEN_STORAGE_KEY = 'muse_access_token'
const MESSAGE_REACTION_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🎉']
const MAX_IMAGE_UPLOAD_SIZE = 5 * 1024 * 1024
const MAX_DOCUMENT_UPLOAD_SIZE = 10 * 1024 * 1024
const MAX_VIDEO_UPLOAD_SIZE = 50 * 1024 * 1024
const IMAGE_MIME_TYPES_BY_EXTENSION = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
}
const VIDEO_MIME_TYPES_BY_EXTENSION = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}
const DOCUMENT_MIME_TYPES_BY_EXTENSION = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

function apiUrl(path) {
  return `${API_BASE_URL}/${path.replace(/^\/+/, '')}`
}

function apiFetch(path, options = {}) {
  return fetch(apiUrl(path), { ...options, credentials: 'include' })
}

function getImageFileError(file) {
  const fileName = typeof file?.name === 'string' ? file.name.toLowerCase() : ''
  const extension = fileName.slice(fileName.lastIndexOf('.'))
  const expectedMimeType = IMAGE_MIME_TYPES_BY_EXTENSION[extension]
  if (!expectedMimeType) return 'Choose a JPEG, PNG, or WebP image.'
  if (file.type !== expectedMimeType) {
    return 'The image type could not be verified. Choose a JPEG, PNG, or WebP image.'
  }
  if (!Number.isFinite(file.size) || file.size < 1) return 'Choose a non-empty image file.'
  if (file.size > MAX_IMAGE_UPLOAD_SIZE) return 'Images must be 5 MB or smaller.'
  return ''
}

function getAttachmentFileError(file) {
  const fileName = typeof file?.name === 'string' ? file.name.toLowerCase() : ''
  const extension = fileName.slice(fileName.lastIndexOf('.'))
  if (IMAGE_MIME_TYPES_BY_EXTENSION[extension]) return getImageFileError(file)
  const expectedMimeType = VIDEO_MIME_TYPES_BY_EXTENSION[extension]
    || DOCUMENT_MIME_TYPES_BY_EXTENSION[extension]
  if (!expectedMimeType) {
    return 'Choose a JPEG, PNG, WebP, MP4, WebM, PDF, DOCX, XLSX, or PPTX file.'
  }
  if (file.type !== expectedMimeType) {
    return 'The selected file type does not match its extension.'
  }
  if (!Number.isFinite(file.size) || file.size < 1) return 'Choose a non-empty file.'
  const isVideo = Boolean(VIDEO_MIME_TYPES_BY_EXTENSION[extension])
  const sizeLimit = isVideo ? MAX_VIDEO_UPLOAD_SIZE : MAX_DOCUMENT_UPLOAD_SIZE
  if (file.size > sizeLimit) {
    return isVideo ? 'Videos must be 50 MB or smaller.' : 'Documents must be 10 MB or smaller.'
  }
  return ''
}

function uploadFormDataWithProgress(path, formData, onProgress) {
  const xhr = new XMLHttpRequest()
  const promise = new Promise((resolve, reject) => {
    const cleanup = () => {
      xhr.upload.removeEventListener('progress', handleProgress)
      xhr.removeEventListener('load', handleLoad)
      xhr.removeEventListener('error', handleError)
      xhr.removeEventListener('abort', handleAbort)
    }
    const handleProgress = (event) => {
      if (event.lengthComputable) {
        onProgress(Math.round((event.loaded / event.total) * 100))
      }
    }
    const handleLoad = () => {
      cleanup()
      const contentType = xhr.getResponseHeader('content-type') || ''
      if (!contentType.includes('application/json')) {
        reject(new Error(`The server returned an invalid response (HTTP ${xhr.status}).`))
        return
      }

      let result
      try {
        result = JSON.parse(xhr.responseText)
      } catch {
        reject(new Error('The server returned an invalid response.'))
        return
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(result.error || 'Unable to upload the file.'))
        return
      }
      resolve(result)
    }
    const handleError = () => {
      cleanup()
      reject(new Error('The file could not be uploaded. Check your connection and try again.'))
    }
    const handleAbort = () => {
      cleanup()
      reject(new DOMException('Upload canceled.', 'AbortError'))
    }

    xhr.upload.addEventListener('progress', handleProgress)
    xhr.addEventListener('load', handleLoad)
    xhr.addEventListener('error', handleError)
    xhr.addEventListener('abort', handleAbort)
    try {
      xhr.open('POST', apiUrl(path))
      xhr.withCredentials = true
      xhr.send(formData)
    } catch (error) {
      cleanup()
      reject(error)
    }
  })

  return { xhr, promise }
}

async function readApiResponse(response) {
  const contentType = response.headers.get('content-type') || ''
  if (!contentType.includes('application/json')) {
    throw new Error(`The server returned an invalid response (HTTP ${response.status}).`)
  }

  let result
  try {
    result = await response.json()
  } catch {
    throw new Error('The server returned an invalid response.')
  }

  if (!response.ok) {
    throw new Error(result.error || 'Unable to complete the request.')
  }
  return result
}

function Icon({ name, size = 21 }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {iconPaths[name]}
    </svg>
  )
}

function Avatar({ name, size = 'medium', online = false, profilePictureUrl = null }) {
  const [loadedPicture, setLoadedPicture] = useState({ url: '', source: '' })
  const safeName = typeof name === 'string' ? name : ''
  const initials = safeName
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0] || '')
    .join('')
    .toUpperCase()

  useEffect(() => {
    if (!profilePictureUrl) return undefined

    const controller = new AbortController()
    let active = true
    let objectUrl = ''

    async function loadProfilePicture() {
      try {
        const response = await apiFetch(profilePictureUrl, { signal: controller.signal })
        if (!response.ok) throw new Error(`Profile picture request failed (HTTP ${response.status}).`)
        const image = await response.blob()
        if (!image.type.startsWith('image/')) throw new Error('The profile picture response was not an image.')
        objectUrl = URL.createObjectURL(image)
        if (active) setLoadedPicture({ url: profilePictureUrl, source: objectUrl })
        else URL.revokeObjectURL(objectUrl)
      } catch (error) {
        if (error.name !== 'AbortError') {
          console.error('Unable to load profile picture:', error.message)
        }
      }
    }

    loadProfilePicture()
    return () => {
      active = false
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [profilePictureUrl])

  const imageSource = loadedPicture.url === profilePictureUrl ? loadedPicture.source : ''

  return (
    <span className={`avatar-wrap avatar-wrap--${size}`}>
      <span className="avatar">
        {imageSource
          ? <img src={imageSource} alt={`${safeName || 'User'} profile picture`} />
          : <span aria-hidden="true">{initials}</span>}
      </span>
      {online && <span className="online-dot" aria-label="Online" />}
    </span>
  )
}

function formatFileSize(sizeBytes) {
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) return ''
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`
}

function MessageAttachment({ attachment, compact = false }) {
  const [preview, setPreview] = useState({ id: '', url: '' })
  const [shouldLoadPreview, setShouldLoadPreview] = useState(false)
  const [downloadError, setDownloadError] = useState('')
  const [isDownloading, setIsDownloading] = useState(false)
  const [videoErrorState, setVideoErrorState] = useState({ id: '', message: '' })
  const previewRef = useRef(null)
  const isImage = attachment.mimeType.startsWith('image/')
  const isVideo = attachment.mimeType.startsWith('video/')
  const canLoadPreview = shouldLoadPreview || typeof IntersectionObserver === 'undefined'
  const previewUrl = preview.id === attachment.id ? preview.url : ''
  const videoError = videoErrorState.id === attachment.id ? videoErrorState.message : ''
  const attachmentTypeLabel = {
    'application/pdf': 'PDF',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCX',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'XLSX',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'PPTX',
    'video/mp4': 'MP4 video',
    'video/webm': 'WebM video',
  }[attachment.mimeType] || 'File'

  useEffect(() => {
    if (!isImage || !previewRef.current) return undefined
    if (typeof IntersectionObserver === 'undefined') return undefined

    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setShouldLoadPreview(true)
        observer.disconnect()
      }
    }, { rootMargin: '160px' })
    observer.observe(previewRef.current)
    return () => observer.disconnect()
  }, [attachment.id, isImage])

  useEffect(() => {
    if (!isImage || !canLoadPreview) return undefined
    const controller = new AbortController()
    let active = true
    let objectUrl = ''

    async function loadPreview() {
      try {
        const response = await apiFetch(attachment.url, { signal: controller.signal })
        if (!response.ok) throw new Error(`Image request failed (HTTP ${response.status}).`)
        const image = await response.blob()
        if (!image.type.startsWith('image/')) throw new Error('The attachment response was not an image.')
        objectUrl = URL.createObjectURL(image)
        if (active) setPreview({ id: attachment.id, url: objectUrl })
        else URL.revokeObjectURL(objectUrl)
      } catch (error) {
        if (error.name !== 'AbortError') {
          setDownloadError('Image preview is unavailable.')
          console.error('Unable to load message image:', error.message)
        }
      }
    }

    loadPreview()
    return () => {
      active = false
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [attachment.id, attachment.url, canLoadPreview, isImage])

  async function downloadAttachment() {
    setDownloadError('')
    setIsDownloading(true)
    try {
      const response = await apiFetch(attachment.url)
      if (!response.ok) {
        let errorMessage = `Download failed (HTTP ${response.status}).`
        try {
          const result = await response.json()
          errorMessage = result.error || errorMessage
        } catch {
          // Keep the HTTP status when the server does not return JSON.
        }
        throw new Error(errorMessage)
      }
      const file = await response.blob()
      const objectUrl = URL.createObjectURL(file)
      const link = document.createElement('a')
      link.href = objectUrl
      link.download = attachment.name
      document.body.append(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(objectUrl)
    } catch (error) {
      setDownloadError(error.message)
    } finally {
      setIsDownloading(false)
    }
  }

  return (
    <div className={`message-attachment${isImage ? ' message-attachment--image' : ''}${isVideo ? ' message-attachment--video' : ''}${compact ? ' message-attachment--compact' : ''}`}>
      {isImage ? (
        <div className="attachment-image-frame" ref={previewRef}>
          {previewUrl
            ? <img src={previewUrl} alt={attachment.name} loading="lazy" />
            : <span>{downloadError || 'Loading image…'}</span>}
        </div>
      ) : isVideo ? (
        <div className="attachment-video-frame">
          {videoError
            ? <span role="status">{videoError}</span>
            : (
              <video
                src={apiUrl(attachment.url)}
                controls
                preload="metadata"
                playsInline
                crossOrigin="use-credentials"
                aria-label={`Video attachment: ${attachment.name}`}
                onError={() => setVideoErrorState({
                  id: attachment.id,
                  message: 'Video preview is unavailable. Try downloading the file.',
                })}
              />
            )}
        </div>
      ) : !compact ? (
        <span className="attachment-file-icon" aria-hidden="true">FILE</span>
      ) : null}
      {!isImage && !compact && (
        <span className="attachment-file-details">
          <strong>{attachment.name}</strong>
          <small>{attachmentTypeLabel} · {formatFileSize(attachment.sizeBytes)}</small>
        </span>
      )}
      <button
        className="attachment-download"
        type="button"
        aria-label={`${isImage ? 'Download image' : isVideo ? 'Download video' : 'Download document'} ${attachment.name}`}
        disabled={isDownloading}
        onClick={downloadAttachment}
      >
        {isDownloading ? 'Downloading…' : isImage ? 'Download image' : isVideo ? 'Download video' : 'Download'}
      </button>
      {downloadError && !isImage && <span className="attachment-error" role="status">{downloadError}</span>}
    </div>
  )
}

function GalleryPhoto({ item, onOpen }) {
  const [isLoaded, setIsLoaded] = useState(false)
  const [hasError, setHasError] = useState(false)

  return (
    <button
      className="media-gallery-photo"
      type="button"
      aria-label={`Open photo ${item.name}`}
      onClick={() => onOpen(item)}
    >
      {!isLoaded && !hasError && <span className="media-gallery-photo-loading">Loading photo…</span>}
      {hasError ? (
        <span className="media-gallery-photo-error">Preview unavailable</span>
      ) : (
        <img
          src={apiUrl(item.url)}
          alt={item.name}
          crossOrigin="use-credentials"
          loading="lazy"
          onLoad={() => setIsLoaded(true)}
          onError={() => setHasError(true)}
        />
      )}
      <span className="media-gallery-photo-caption">{item.name}</span>
    </button>
  )
}

function GalleryVideo({ item }) {
  const [hasError, setHasError] = useState(false)

  return (
    <article className="media-gallery-video">
      {hasError ? (
        <div className="media-gallery-video-error" role="status">
          Video preview unavailable
        </div>
      ) : (
        <video
          src={apiUrl(item.url)}
          controls
          playsInline
          preload="metadata"
          crossOrigin="use-credentials"
          aria-label={`Video shared by ${item.senderDisplayName}: ${item.name}`}
          onError={() => setHasError(true)}
        />
      )}
      <div className="media-gallery-video-details">
        <strong>{item.name}</strong>
        <small>{item.senderDisplayName} · {formatMediaDate(item.uploadedAt)}</small>
      </div>
    </article>
  )
}

function Login({ onLogin, message }) {
  const [showPassword, setShowPassword] = useState(false)
  const [isRegistering, setIsRegistering] = useState(false)
  const [error, setError] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)

  async function handleSubmit(event) {
    event.preventDefault()
    setError('')
    setIsSubmitting(true)
    const formData = new FormData(event.currentTarget)
    const credentials = {
      email: formData.get('email'),
      password: formData.get('password'),
      rememberMe: formData.get('rememberMe') === 'on',
    }

    if (isRegistering) {
      credentials.username = formData.get('username')
    }

    try {
      await onLogin(credentials, isRegistering)
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <main className="login-page">
      <section className="login-card">
        <div className="login-intro">
          <a className="login-brand" href="#" aria-label="muse">muse<span>.</span></a>
          <div className="login-intro-copy">
            <span className="login-eyebrow">YOUR SPACE TO CONNECT</span>
            <h1>Good conversations<br />start here.</h1>
            <p>A private place to talk with people you know.</p>
          </div>
          <div className="login-message-preview" aria-hidden="true">
            <div className="preview-message preview-message--received">Your conversations belong to you.</div>
            <div className="preview-message preview-message--sent">Sign in to get started.</div>
          </div>
          <div className="login-intro-footer"><span /> Private conversations, just for you</div>
        </div>

        <div className="login-form-panel">
          <div className="login-form-heading">
            <span className="login-mobile-brand">muse<span>.</span></span>
            <h2>{isRegistering ? 'Create your account' : 'Welcome back'}</h2>
            <p>{isRegistering ? 'Create an account to start chatting.' : 'Log in to continue to your messages.'}</p>
          </div>
          <form className="login-form" onSubmit={handleSubmit}>
            {isRegistering && (
              <label>
                <span>Username</span>
                <input
                  type="text"
                  name="username"
                  placeholder="your_username"
                  autoComplete="username"
                  minLength="2"
                  maxLength="32"
                  pattern="[A-Za-z0-9_]{2,32}"
                  title="Use 2–32 letters, numbers, or underscores."
                  required
                />
              </label>
            )}
            <label>
              <span>Email address</span>
              <input type="email" name="email" placeholder="you@example.com" autoComplete="email" required />
            </label>
            <label>
              <span>Password</span>
              <span className="password-field">
                <input
                  type={showPassword ? 'text' : 'password'}
                  name="password"
                  placeholder="Enter your password"
                  autoComplete={isRegistering ? 'new-password' : 'current-password'}
                  minLength={isRegistering ? 8 : undefined}
                  required
                />
                <button
                  type="button"
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  onClick={() => setShowPassword((visible) => !visible)}
                >
                  {showPassword ? 'Hide' : 'Show'}
                </button>
              </span>
            </label>
            <div className="login-options">
              <label className="remember-option">
                <input type="checkbox" name="rememberMe" />
                <span>Remember me</span>
              </label>
            </div>
            {(error || message) && <p className="login-error" role="alert">{error || message}</p>}
            <button className="login-submit" type="submit" disabled={isSubmitting}>
              {isSubmitting ? 'Please wait…' : isRegistering ? 'Create account' : 'Log in'}
            </button>
          </form>
          <p className="login-demo-note">
            {isRegistering ? 'Already have an account?' : 'New to muse?'}{' '}
            <button
              className="login-mode-toggle"
              type="button"
              onClick={() => {
                setIsRegistering((registering) => !registering)
                setError('')
              }}
            >
              {isRegistering ? 'Log in' : 'Create an account'}
            </button>
          </p>
        </div>
      </section>
      <footer className="login-footer">© 2026 muse <span>·</span> Private messaging</footer>
    </main>
  )
}

function formatTime(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date)
}

function formatMediaDate(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(date)
}

function messagePreview(message) {
  if (message.messageType === 'deleted') return 'Message deleted'
  if (message.content) return message.content
  if (message.attachment?.mimeType?.startsWith('image/')) return 'Image'
  if (message.attachment?.mimeType?.startsWith('video/')) return 'Video'
  return message.attachment?.name || ''
}

function mergeMessages(current, incoming) {
  const byId = new Map(current.map((message) => [message.id, message]))
  incoming.forEach((message) => {
    const previous = byId.get(message.id)
    byId.set(message.id, {
      ...previous,
      ...message,
      deliveredAt: message.deliveredAt ?? previous?.deliveredAt ?? null,
      readAt: message.readAt ?? previous?.readAt ?? null,
    })
  })
  return [...byId.values()].sort((first, second) => {
    const timeDifference = new Date(first.createdAt) - new Date(second.createdAt)
    if (timeDifference) return timeDifference
    return first.id.length - second.id.length || first.id.localeCompare(second.id)
  })
}

function groupConversation(group) {
  return {
    ...group,
    id: `group:${group.id}`,
    groupId: group.id,
    type: 'group',
    participantDisplayName: group.name,
    participantProfilePictureUrl: group.pictureUrl,
    lastMessage: group.lastMessage || '',
    lastMessageAt: group.lastMessageAt || null,
  }
}

function isGroupConversationId(conversationId) {
  return typeof conversationId === 'string' && conversationId.startsWith('group:')
}

function notificationConversationKey(type, id) {
  return `${type}:${id}`
}

function groupIdFromConversationId(conversationId) {
  return isGroupConversationId(conversationId) ? conversationId.slice('group:'.length) : ''
}

function sortConversations(items) {
  return [...items].sort((first, second) => (
    new Date(second.lastMessageAt || second.updatedAt || second.createdAt || 0)
    - new Date(first.lastMessageAt || first.updatedAt || first.createdAt || 0)
  ))
}

function App() {
  const [user, setUser] = useState(null)
  const [authStatus, setAuthStatus] = useState('checking')
  const [authMessage, setAuthMessage] = useState('')
  const [conversations, setConversations] = useState([])
  const [contacts, setContacts] = useState([])
  const [activeId, setActiveIdState] = useState('')
  const [messagesByConversation, setMessagesByConversation] = useState({})
  const [historyByConversation, setHistoryByConversation] = useState({})
  const [notificationPreferences, setNotificationPreferences] = useState({
    enabled: true,
    showPreview: false,
  })
  const [notificationSettingsLoaded, setNotificationSettingsLoaded] = useState(false)
  const [unreadCounts, setUnreadCounts] = useState({})
  const [mutedConversationKeys, setMutedConversationKeys] = useState([])
  const [notificationToast, setNotificationToast] = useState(null)
  const [notificationSettingsOpen, setNotificationSettingsOpen] = useState(false)
  const [notificationSettingsError, setNotificationSettingsError] = useState('')
  const [isSavingNotificationSettings, setIsSavingNotificationSettings] = useState(false)
  const [notificationPermission, setNotificationPermission] = useState(() => (
    typeof Notification === 'undefined' ? 'unsupported' : Notification.permission
  ))
  const [theme, setTheme] = useState(() => (
    window.localStorage.getItem('muse_theme') === 'dark' ? 'dark' : 'light'
  ))
  const [typingParticipant, setTypingParticipant] = useState(null)
  const [editingMessage, setEditingMessage] = useState(null)
  const [reactionPickerMessageId, setReactionPickerMessageId] = useState('')
  const [messageActionsMessageId, setMessageActionsMessageId] = useState('')
  const [deleteDialog, setDeleteDialog] = useState(null)
  const [pendingMessageActionId, setPendingMessageActionId] = useState('')
  const [socketReconnectVersion, setSocketReconnectVersion] = useState(0)
  const [search, setSearch] = useState('')
  const [messageSearchTerm, setMessageSearchTerm] = useState('')
  const [messageSearchScope, setMessageSearchScope] = useState('all')
  const [messageSearchResults, setMessageSearchResults] = useState(null)
  const [isSearchingMessages, setIsSearchingMessages] = useState(false)
  const [messageSearchError, setMessageSearchError] = useState('')
  const [searchNavigation, setSearchNavigation] = useState(null)
  const [highlightedMessageId, setHighlightedMessageId] = useState('')
  const [draft, setDraft] = useState('')
  const [mobileChatOpen, setMobileChatOpen] = useState(false)
  const [isLoadingChats, setIsLoadingChats] = useState(true)
  const [isLoadingMessages, setIsLoadingMessages] = useState(false)
  const [isLoadingOlderMessages, setIsLoadingOlderMessages] = useState(false)
  const [isSending, setIsSending] = useState(false)
  const [isUploadingAttachment, setIsUploadingAttachment] = useState(false)
  const [attachmentUploadProgress, setAttachmentUploadProgress] = useState(0)
  const [selectedImageAttachment, setSelectedImageAttachment] = useState(null)
  const [conversationView, setConversationView] = useState('messages')
  const [mediaCategory, setMediaCategory] = useState('photos')
  const [mediaGallery, setMediaGallery] = useState({
    key: '',
    requestKey: '',
    items: [],
    cursor: '',
    hasMore: false,
  })
  const [loadingMoreMediaKey, setLoadingMoreMediaKey] = useState('')
  const [mediaGalleryError, setMediaGalleryError] = useState({ requestKey: '', message: '' })
  const [mediaRefreshKey, setMediaRefreshKey] = useState(0)
  const [mediaViewer, setMediaViewer] = useState(null)
  const [mediaViewerError, setMediaViewerError] = useState('')
  const [mediaDeleteDialog, setMediaDeleteDialog] = useState(null)
  const [mediaDeleteError, setMediaDeleteError] = useState('')
  const [pendingMediaDeletionId, setPendingMediaDeletionId] = useState('')
  const setActiveId = useCallback((nextActiveId) => {
    setSelectedImageAttachment(null)
    setMediaDeleteDialog(null)
    setActiveIdState(nextActiveId)
  }, [])
  const [isContactPickerOpen, setIsContactPickerOpen] = useState(false)
  const [isGroupCreationOpen, setIsGroupCreationOpen] = useState(false)
  const [groupNameDraft, setGroupNameDraft] = useState('')
  const [selectedGroupMemberIds, setSelectedGroupMemberIds] = useState([])
  const [groupPictureFile, setGroupPictureFile] = useState(null)
  const [groupCreationError, setGroupCreationError] = useState('')
  const [isCreatingGroup, setIsCreatingGroup] = useState(false)
  const [groupDialog, setGroupDialog] = useState(null)
  const [groupInfo, setGroupInfo] = useState(null)
  const [groupInfoCursor, setGroupInfoCursor] = useState('')
  const [groupNameEdit, setGroupNameEdit] = useState('')
  const [selectedAddMemberIds, setSelectedAddMemberIds] = useState([])
  const [groupManageError, setGroupManageError] = useState('')
  const [isUpdatingGroup, setIsUpdatingGroup] = useState(false)
  const [contactError, setContactError] = useState('')
  const [profileDialog, setProfileDialog] = useState(null)
  const [profileDraft, setProfileDraft] = useState({ displayName: '', bio: '' })
  const [isEditingProfile, setIsEditingProfile] = useState(false)
  const [profileError, setProfileError] = useState('')
  const [isSavingProfile, setIsSavingProfile] = useState(false)
  const [isUpdatingPicture, setIsUpdatingPicture] = useState(false)
  const [profilePictureSelection, setProfilePictureSelection] = useState(null)
  const [profilePictureUploadProgress, setProfilePictureUploadProgress] = useState(0)
  const [error, setError] = useState('')
  const userId = user?.id || ''
  const socketRef = useRef(null)
  const activeIdRef = useRef(activeId)
  const mediaGalleryOpenRef = useRef(conversationView === 'media')
  const mobileChatOpenRef = useRef(mobileChatOpen)
  const groupDialogRef = useRef(groupDialog)
  const pendingReceiptEventsRef = useRef([])
  const typingTimerRef = useRef(null)
  const typingConversationRef = useRef('')
  const threadRef = useRef(null)
  const scrollPreservationRef = useRef(null)
  const notificationPreferencesRef = useRef(notificationPreferences)
  const notificationSettingsLoadedRef = useRef(notificationSettingsLoaded)
  const mutedConversationKeysRef = useRef(mutedConversationKeys)
  const notificationPermissionRef = useRef(notificationPermission)
  const notificationRefreshTimerRef = useRef(null)
  const notificationToastTimerRef = useRef(null)
  const notifyIncomingMessageRef = useRef(() => {})
  const attachmentInputRef = useRef(null)
  const uploadRequestRef = useRef(null)
  const mediaPageRequestRef = useRef(null)
  const profilePictureUploadRef = useRef(null)
  const longPressTimerRef = useRef(null)

  useEffect(() => {
    activeIdRef.current = activeId
    mediaGalleryOpenRef.current = conversationView === 'media'
    mobileChatOpenRef.current = mobileChatOpen
    notificationPreferencesRef.current = notificationPreferences
    notificationSettingsLoadedRef.current = notificationSettingsLoaded
    mutedConversationKeysRef.current = mutedConversationKeys
    notificationPermissionRef.current = notificationPermission
  })

  useEffect(() => {
    const previewUrl = selectedImageAttachment?.previewUrl
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl)
    }
  }, [selectedImageAttachment?.previewUrl])

  useEffect(() => {
    const previewUrl = profilePictureSelection?.previewUrl
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl)
    }
  }, [profilePictureSelection?.previewUrl])

  useEffect(() => {
    window.sessionStorage.removeItem(LEGACY_TOKEN_STORAGE_KEY)
  }, [])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    window.localStorage.setItem('muse_theme', theme)
  }, [theme])

  useEffect(() => () => {
    if (notificationRefreshTimerRef.current !== null) {
      clearTimeout(notificationRefreshTimerRef.current)
    }
    if (notificationToastTimerRef.current !== null) {
      clearTimeout(notificationToastTimerRef.current)
    }
  }, [])

  useEffect(() => {
    groupDialogRef.current = groupDialog
  }, [groupDialog])

  useEffect(() => {
    notifyIncomingMessageRef.current = notifyIncomingMessage
  })

  useEffect(() => () => {
    if (longPressTimerRef.current !== null) {
      clearTimeout(longPressTimerRef.current)
    }
  }, [])

  useEffect(() => {
    const conversationId = activeId
    const currentUserId = userId
    return () => {
      const upload = uploadRequestRef.current
      if (upload?.conversationId === conversationId && upload?.userId === currentUserId) {
        upload.xhr.abort()
      }
    }
  }, [activeId, userId])

  function applyProfileUpdate(profile) {
    setUser((current) => (
      current?.id === profile.id ? { ...current, ...profile } : current
    ))
    setContacts((current) => current.map((contact) => (
      contact.id === profile.id
        ? {
            ...contact,
            displayName: profile.displayName,
            bio: profile.bio,
            profilePictureUrl: profile.profilePictureUrl,
          }
        : contact
    )))
    setConversations((current) => current.map((conversation) => (
      conversation.participantId === profile.id
        ? {
            ...conversation,
            participantDisplayName: profile.displayName,
            participantBio: profile.bio,
            participantProfilePictureUrl: profile.profilePictureUrl,
          }
        : conversation
    )))
    setMessagesByConversation((current) => {
      let changed = false
      const updated = Object.fromEntries(
        Object.entries(current).map(([conversationId, messages]) => [
          conversationId,
          messages.map((message) => {
            if (message.senderId !== profile.id) return message
            changed = true
            return {
              ...message,
              senderDisplayName: profile.displayName,
              senderProfilePictureUrl: profile.profilePictureUrl,
            }
          }),
        ]),
      )
      return changed ? updated : current
    })
    setGroupInfo((current) => (
      current
        ? {
            ...current,
            members: current.members.map((member) => (
              member.id === profile.id
                ? {
                    ...member,
                    displayName: profile.displayName,
                    profilePictureUrl: profile.profilePictureUrl,
                  }
                : member
            )),
          }
        : current
    ))
    setProfileDialog((current) => (
      current?.id === profile.id ? { ...current, ...profile } : current
    ))
  }

  function emitReceipt(eventName, payload) {
    const socket = socketRef.current
    if (!socket?.connected) {
      pendingReceiptEventsRef.current.push({ eventName, payload })
      return
    }

    socket.emit(eventName, payload, (result) => {
      if (result?.error) setError(result.error)
    })
  }

  function applyNotificationSummary(summary) {
    if (
      !Array.isArray(summary?.conversations)
      || !Array.isArray(summary?.mutedConversations)
      || typeof summary?.preferences?.enabled !== 'boolean'
      || typeof summary?.preferences?.showPreview !== 'boolean'
    ) {
      throw new Error('The server returned invalid notification settings.')
    }

    const counts = {}
    summary.conversations.forEach((conversation) => {
      if (
        ['direct', 'group'].includes(conversation.type)
        && typeof conversation.id === 'string'
        && Number.isInteger(conversation.unreadCount)
        && conversation.unreadCount > 0
      ) {
        counts[notificationConversationKey(conversation.type, conversation.id)] =
          conversation.unreadCount
      }
    })
    setNotificationPreferences(summary.preferences)
    setNotificationSettingsLoaded(true)
    setUnreadCounts(counts)
    setMutedConversationKeys(summary.mutedConversations
      .filter((conversation) => (
        ['direct', 'group'].includes(conversation.type)
        && typeof conversation.id === 'string'
      ))
      .map((conversation) => notificationConversationKey(conversation.type, conversation.id)))
  }

  async function refreshNotificationSummary(signal) {
    const response = await apiFetch('notifications/summary', { signal })
    applyNotificationSummary(await readApiResponse(response))
  }

  async function retryNotificationSummary() {
    setNotificationSettingsError('')
    try {
      await refreshNotificationSummary()
    } catch (requestError) {
      setNotificationSettingsError(requestError.message)
    }
  }

  function openNotifiedConversation(conversationId) {
    stopTyping()
    setMessageSearchResults(null)
    setSearchNavigation(null)
    setTypingParticipant(null)
    setDraft('')
    setActiveId(conversationId)
    setMobileChatOpen(true)
    dismissNotificationToast()
  }

  function dismissNotificationToast() {
    if (notificationToastTimerRef.current !== null) {
      clearTimeout(notificationToastTimerRef.current)
      notificationToastTimerRef.current = null
    }
    setNotificationToast(null)
  }

  function notifyIncomingMessage(message, isGroup) {
    if (message.senderId === userId) return
    const conversationId = isGroup ? `group:${message.groupId}` : message.conversationId
    if (
      document.visibilityState === 'visible'
      && isConversationVisible(conversationId)
    ) {
      return
    }

    const conversationKey = notificationConversationKey(
      isGroup ? 'group' : 'direct',
      isGroup ? message.groupId : message.conversationId,
    )
    if (!notificationSettingsLoadedRef.current) return
    const preferences = notificationPreferencesRef.current
    if (!preferences.enabled || mutedConversationKeysRef.current.includes(conversationKey)) return

    const sender = message.senderDisplayName || message.senderUsername || 'Someone'
    const title = isGroup ? `${sender} sent a group message` : `${sender} sent you a message`
    const preview = message.content
      || (message.attachment?.mimeType?.startsWith('image/')
        ? 'Image'
        : message.attachment?.name || 'Attachment')
    const body = preferences.showPreview ? preview : 'New message'
    if (document.visibilityState === 'hidden' && notificationPermissionRef.current === 'granted') {
      try {
        const notification = new Notification(title, { body, tag: conversationKey })
        notification.onclick = () => {
          window.focus()
          openNotifiedConversation(conversationId)
          notification.close()
        }
        return
      } catch {
        setError('Browser notification could not be displayed.')
      }
    }

    setNotificationToast({ conversationId, title, body })
    if (notificationToastTimerRef.current !== null) {
      clearTimeout(notificationToastTimerRef.current)
    }
    notificationToastTimerRef.current = setTimeout(() => {
      notificationToastTimerRef.current = null
      setNotificationToast(null)
    }, 6000)
  }

  async function updateNotificationPreferences(changes) {
    setNotificationSettingsError('')
    setIsSavingNotificationSettings(true)
    try {
      const response = await apiFetch('notifications/preferences', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(changes),
      })
      const result = await readApiResponse(response)
      if (
        typeof result.preferences?.enabled !== 'boolean'
        || typeof result.preferences?.showPreview !== 'boolean'
      ) {
        throw new Error('The server returned invalid notification settings.')
      }
      setNotificationPreferences(result.preferences)
    } catch (requestError) {
      setNotificationSettingsError(requestError.message)
    } finally {
      setIsSavingNotificationSettings(false)
    }
  }

  async function toggleConversationMute(conversation) {
    const isGroup = conversation.type === 'group'
    const conversationId = isGroup ? conversation.groupId : conversation.id
    const key = notificationConversationKey(isGroup ? 'group' : 'direct', conversationId)
    const isMuted = mutedConversationKeysRef.current.includes(key)
    try {
      const response = await apiFetch(
        `${isGroup ? 'groups' : 'conversations'}/${encodeURIComponent(conversationId)}/notifications/mute`,
        { method: isMuted ? 'DELETE' : 'PUT' },
      )
      const result = await readApiResponse(response)
      setMutedConversationKeys((current) => (
        result.muted
          ? [...new Set([...current, key])]
          : current.filter((value) => value !== key)
      ))
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  async function requestNotificationPermission() {
    if (typeof Notification === 'undefined') {
      setNotificationPermission('unsupported')
      return
    }
    try {
      setNotificationPermission(await Notification.requestPermission())
      setNotificationSettingsError('')
    } catch (requestError) {
      setNotificationSettingsError(requestError.message || 'Unable to request browser notifications.')
    }
  }

  function clearNotificationState() {
    dismissNotificationToast()
    if (notificationRefreshTimerRef.current !== null) {
      clearTimeout(notificationRefreshTimerRef.current)
      notificationRefreshTimerRef.current = null
    }
    setNotificationPreferences({ enabled: true, showPreview: false })
    setNotificationSettingsLoaded(false)
    setUnreadCounts({})
    setMutedConversationKeys([])
    setNotificationSettingsOpen(false)
  }

  function clearMessageActionState() {
    clearMessageHold()
    setEditingMessage(null)
    setReactionPickerMessageId('')
    setMessageActionsMessageId('')
    setDeleteDialog(null)
    setPendingMessageActionId('')
  }

  function clearMessageHold() {
    if (longPressTimerRef.current !== null) {
      clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
  }

  function startMessageHold(event, messageId) {
    if (event.button !== 0) return
    clearMessageHold()
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null
      setReactionPickerMessageId('')
      setMessageActionsMessageId(messageId)
    }, 550)
  }

  function isConversationVisible(conversationId) {
    const isMobile = window.matchMedia('(max-width: 760px)').matches
    return activeIdRef.current === conversationId
      && (!isMobile || mobileChatOpenRef.current)
  }

  function stopTyping(conversationId = typingConversationRef.current) {
    if (typingTimerRef.current !== null) {
      clearTimeout(typingTimerRef.current)
      typingTimerRef.current = null
    }
    if (!conversationId || typingConversationRef.current !== conversationId) return

    typingConversationRef.current = ''
    const socket = socketRef.current
    if (!socket?.connected) return
    if (isGroupConversationId(conversationId)) {
      socket.emit('group:typing:stop', { groupId: groupIdFromConversationId(conversationId) })
    } else {
      socket.emit('typing:stop', { conversationId })
    }
  }

  function handleDraftChange(event) {
    const nextDraft = event.target.value
    setDraft(nextDraft)
    if (!nextDraft.trim() || !activeId) {
      stopTyping()
      return
    }

    const socket = socketRef.current
    if (!socket?.connected) return
    if (typingConversationRef.current !== activeId) {
      stopTyping()
      typingConversationRef.current = activeId
      if (isGroupConversationId(activeId)) {
        socket.emit('group:typing:start', { groupId: groupIdFromConversationId(activeId) })
      } else {
        socket.emit('typing:start', { conversationId: activeId })
      }
    }

    if (typingTimerRef.current !== null) clearTimeout(typingTimerRef.current)
    typingTimerRef.current = setTimeout(() => stopTyping(activeId), 2000)
  }

  function joinGroupRooms(groups) {
    const socket = socketRef.current
    if (!socket?.connected) return
    groups.forEach((group) => {
      const groupId = group.groupId || group.id
      socket.emit('group:join', { groupId }, (result) => {
        if (result?.error) setError(result.error)
      })
    })
  }

  async function refreshGroups() {
    const response = await apiFetch('groups')
    const result = await readApiResponse(response)
    const groups = result.groups.map(groupConversation)
    joinGroupRooms(groups)
    setConversations((current) => sortConversations([
      ...current.filter((conversation) => conversation.type !== 'group'),
      ...groups,
    ]))
    return groups
  }

  async function loadGroupInfo(groupId, after = '', append = false) {
    const query = new URLSearchParams({ limit: '50' })
    if (after) query.set('after', after)
    const response = await apiFetch(
      `groups/${encodeURIComponent(groupId)}?${query.toString()}`,
    )
    const result = await readApiResponse(response)
    setGroupManageError('')
    setGroupInfo((current) => ({
      group: result.group,
      members: append && current?.group.id === groupId
        ? [...current.members, ...result.members]
        : result.members,
      nextCursor: result.nextCursor,
    }))
    setGroupInfoCursor(result.nextCursor || '')
    setGroupNameEdit(result.group.name)
    return result
  }

  useEffect(() => {
    const controller = new AbortController()

    async function restoreSession() {
      try {
        const response = await apiFetch('auth/me', { signal: controller.signal })
        if (response.status === 401) {
          setAuthStatus('signedOut')
          return
        }
        const result = await readApiResponse(response)
        setUser(result.user)
        setAuthStatus('signedIn')
      } catch (requestError) {
        if (requestError.name === 'AbortError') return
        setAuthMessage(requestError.message)
        setAuthStatus('signedOut')
      }
    }

    restoreSession()
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (!userId) return undefined
    const controller = new AbortController()
    setIsLoadingChats(true)

    async function loadChats() {
      try {
        const [conversationResponse, userResponse, groupResponse] = await Promise.all([
          apiFetch('conversations', { signal: controller.signal }),
          apiFetch('users', { signal: controller.signal }),
          apiFetch('groups', { signal: controller.signal }),
        ])
        const [conversationResult, userResult, groupResult] = await Promise.all([
          readApiResponse(conversationResponse),
          readApiResponse(userResponse),
          readApiResponse(groupResponse),
        ])
        const groups = groupResult.groups.map(groupConversation)
        const items = sortConversations([
          ...conversationResult.conversations.map((conversation) => ({
            ...conversation,
            type: 'direct',
          })),
          ...groups,
        ])
        setConversations(items)
        joinGroupRooms(groups)
        setContacts(userResult.users)
        setActiveId((current) => (
          items.some((item) => item.id === current) ? current : items[0]?.id || ''
        ))
      } catch (requestError) {
        if (requestError.name !== 'AbortError') setError(requestError.message)
      } finally {
        if (!controller.signal.aborted) setIsLoadingChats(false)
      }
    }

    loadChats()
    return () => controller.abort()
  }, [userId, setActiveId])

  useEffect(() => {
    if (!userId) return undefined

    const controller = new AbortController()
    refreshNotificationSummary(controller.signal).catch((requestError) => {
      if (requestError.name !== 'AbortError') setError(requestError.message)
    })
    return () => controller.abort()
  }, [userId, socketReconnectVersion])

  useEffect(() => {
    if (!userId) return undefined
    const socketOrigin = new URL(API_BASE_URL, window.location.origin).origin
    const socket = io(socketOrigin, {
      withCredentials: true,
      auth: (callback) => {
        apiFetch('auth/socket-ticket')
          .then(readApiResponse)
          .then(({ ticket }) => callback({ ticket }))
          .catch(() => callback({}))
      },
    })
    socketRef.current = socket
    let hasConnected = false

    function joinActiveConversation() {
      const conversationId = activeIdRef.current
      if (!conversationId) return
      if (isGroupConversationId(conversationId)) {
        socket.emit('group:join', { groupId: groupIdFromConversationId(conversationId) }, (result) => {
          if (result?.error) setError(result.error)
        })
      } else {
        socket.emit('conversation:join', { conversationId }, (result) => {
          if (result?.error) setError(result.error)
        })
      }
    }

    async function joinAllGroupRooms() {
      try {
        const response = await apiFetch('groups')
        const result = await readApiResponse(response)
        joinGroupRooms(result.groups)
      } catch (requestError) {
        setError(requestError.message)
      }
    }

    function refreshActiveMediaGallery(conversationId) {
      if (
        mediaGalleryOpenRef.current
        && activeIdRef.current === conversationId
      ) {
        setMediaRefreshKey((current) => current + 1)
      }
    }

    function handleMessage(message) {
      notifyIncomingMessageRef.current(message, false)
      if (message.attachment) {
        refreshActiveMediaGallery(message.conversationId)
      }
      setMessagesByConversation((current) => ({
        ...current,
        [message.conversationId]: mergeMessages(
          current[message.conversationId] || [],
          [message],
        ),
      }))
      setConversations((current) => current.map((conversation) => (
        conversation.id === message.conversationId
          ? {
              ...conversation,
              lastMessage: messagePreview(message),
              lastMessageAt: message.createdAt,
            }
          : conversation
      )))
      if (message.senderId !== userId) {
        emitReceipt('message:delivered', {
          conversationId: message.conversationId,
          messageIds: [message.id],
        })
      }
    }

    function handleMessageStatus(receipt) {
      if (
        typeof receipt?.conversationId !== 'string'
        || !Array.isArray(receipt.messageIds)
        || !['delivered', 'read'].includes(receipt.status)
        || typeof receipt.timestamp !== 'string'
      ) {
        return
      }

      const messageIds = new Set(receipt.messageIds)
      setMessagesByConversation((current) => {
        const messages = current[receipt.conversationId] || []
        let changed = false
        const updatedMessages = messages.map((message) => {
          if (
            !messageIds.has(message.id)
            || message.senderId !== userId
            || (receipt.status === 'delivered' && message.deliveredAt)
            || (receipt.status === 'read' && message.readAt)
          ) {
            return message
          }

          changed = true
          return {
            ...message,
            deliveredAt: message.deliveredAt || receipt.timestamp,
            readAt: receipt.status === 'read'
              ? message.readAt || receipt.timestamp
              : message.readAt,
          }
        })
        return changed
          ? { ...current, [receipt.conversationId]: updatedMessages }
          : current
      })
    }

    function handleGroupMessage(message) {
      if (
        typeof message?.groupId !== 'string'
        || typeof message.id !== 'string'
        || typeof message.senderId !== 'string'
      ) {
        return
      }
      notifyIncomingMessageRef.current(message, true)
      const conversationId = `group:${message.groupId}`
      if (message.attachment) {
        refreshActiveMediaGallery(conversationId)
      }
      setMessagesByConversation((current) => ({
        ...current,
        [conversationId]: mergeMessages(
          current[conversationId] || [],
          [message],
        ),
      }))
      setConversations((current) => sortConversations(current.map((conversation) => (
        conversation.id === conversationId
          ? {
              ...conversation,
              lastMessage: messagePreview(message),
              lastMessageAt: message.createdAt,
            }
          : conversation
      ))))
      if (message.senderId !== userId) {
        emitReceipt('group:message:delivered', {
          groupId: message.groupId,
          messageIds: [message.id],
        })
      }
    }

    function handleReactionUpdate(update, isGroup) {
      const conversationId = isGroup ? `group:${update?.groupId}` : update?.conversationId
      if (
        typeof conversationId !== 'string'
        || typeof update?.messageId !== 'string'
        || !Array.isArray(update.reactions)
      ) {
        return
      }
      setMessagesByConversation((current) => {
        const messages = current[conversationId] || []
        let changed = false
        const updated = messages.map((message) => {
          if (message.id !== update.messageId) return message
          changed = true
          return { ...message, reactions: update.reactions }
        })
        return changed ? { ...current, [conversationId]: updated } : current
      })
    }

    function handleEditedMessage(update, isGroup) {
      const conversationId = isGroup ? `group:${update?.groupId}` : update?.conversationId
      if (
        typeof conversationId !== 'string'
        || typeof update?.messageId !== 'string'
        || typeof update.content !== 'string'
      ) {
        return
      }
      setMessagesByConversation((current) => {
        const messages = current[conversationId] || []
        let changed = false
        const updated = messages.map((message) => {
          if (message.id !== update.messageId) return message
          changed = true
          return { ...message, content: update.content, editedAt: update.editedAt }
        })
        return changed ? { ...current, [conversationId]: updated } : current
      })
      setConversations((current) => current.map((conversation) => (
        conversation.id === conversationId
          && conversation.lastMessageAt === update.createdAt
          ? { ...conversation, lastMessage: update.content }
          : conversation
      )))
      setEditingMessage((current) => (
        current?.conversationId === conversationId
          && current.messageId === update.messageId
          ? null
          : current
      ))
    }

    function handleDeletedMessage(update, isGroup) {
      const conversationId = isGroup ? `group:${update?.groupId}` : update?.conversationId
      if (
        typeof conversationId !== 'string'
        || typeof update?.messageId !== 'string'
        || !['me', 'everyone'].includes(update.scope)
      ) {
        return
      }
      refreshActiveMediaGallery(conversationId)
      setMessagesByConversation((current) => {
        const messages = current[conversationId] || []
        const updated = update.scope === 'me'
          ? messages.filter((message) => message.id !== update.messageId)
          : messages.map((message) => (
              message.id === update.messageId
                ? {
                    ...message,
                    content: null,
                    messageType: 'deleted',
                    deletedAt: update.deletedAt,
                    editedAt: null,
                    attachment: null,
                    reactions: [],
                  }
                : message
            ))
        return updated.length === messages.length
          && update.scope === 'everyone'
          && !messages.some((message) => message.id === update.messageId)
          ? current
          : { ...current, [conversationId]: updated }
      })
      setConversations((current) => current.map((conversation) => (
        conversation.id === conversationId
          && conversation.lastMessageAt === update.createdAt
          ? {
              ...conversation,
              lastMessage: update.scope === 'me'
                ? 'Message deleted for you'
                : 'Message deleted',
            }
          : conversation
      )))
      setEditingMessage((current) => (
        current?.conversationId === conversationId && current.messageId === update.messageId
          ? null
          : current
      ))
      setMessageActionsMessageId((current) => (
        current === update.messageId ? '' : current
      ))
      setReactionPickerMessageId((current) => current === update.messageId ? '' : current)
      setDeleteDialog((current) => (
        current?.conversationId === conversationId && current.messageId === update.messageId
          ? null
          : current
      ))
    }

    function handleDirectReactionUpdate(update) {
      handleReactionUpdate(update, false)
    }

    function handleGroupReactionUpdate(update) {
      handleReactionUpdate(update, true)
    }

    function handleDirectMessageEdited(update) {
      handleEditedMessage(update, false)
    }

    function handleGroupMessageEdited(update) {
      handleEditedMessage(update, true)
    }

    function handleDirectMessageDeleted(update) {
      handleDeletedMessage(update, false)
    }

    function handleGroupMessageDeleted(update) {
      handleDeletedMessage(update, true)
    }

    function handleGroupReceipt(receipt) {
      if (
        typeof receipt?.groupId !== 'string'
        || !Array.isArray(receipt.messageIds)
        || !['delivered', 'read'].includes(receipt.status)
      ) {
        return
      }
      const messageIds = new Set(receipt.messageIds)
      const conversationId = `group:${receipt.groupId}`
      setMessagesByConversation((current) => {
        const messages = current[conversationId] || []
        let changed = false
        const updated = messages.map((message) => {
          if (!messageIds.has(message.id) || message.senderId !== userId) return message
          changed = true
          return {
            ...message,
            deliveredCount: receipt.status === 'delivered'
              ? Math.min(message.recipientCount, (message.deliveredCount || 0) + 1)
              : message.deliveredCount,
            readCount: receipt.status === 'read'
              ? Math.min(message.recipientCount, (message.readCount || 0) + 1)
              : message.readCount,
          }
        })
        return changed ? { ...current, [conversationId]: updated } : current
      })
    }

    function handleGroupUpdated(update) {
      if (typeof update?.groupId !== 'string') return
      const conversationId = `group:${update.groupId}`
      setConversations((current) => current.map((conversation) => (
        conversation.id === conversationId
          ? {
              ...conversation,
              name: update.name,
              participantDisplayName: update.name,
              pictureUrl: update.pictureUrl,
              participantProfilePictureUrl: update.pictureUrl,
              updatedAt: update.updatedAt,
            }
          : conversation
      )))
      setGroupInfo((current) => (
        current?.group.id === update.groupId
          ? {
              ...current,
              group: {
                ...current.group,
                name: update.name,
                pictureUrl: update.pictureUrl,
                updatedAt: update.updatedAt,
              },
            }
          : current
      ))
    }

    function removeGroupFromInbox(groupId) {
      const conversationId = `group:${groupId}`
      stopTyping(conversationId)
      const wasActive = activeIdRef.current === conversationId
      if (wasActive) clearMessageActionState()
      setConversations((current) => current.filter((conversation) => (
        conversation.id !== conversationId
      )))
      setMessagesByConversation((current) => {
        const next = { ...current }
        delete next[conversationId]
        return next
      })
      setHistoryByConversation((current) => {
        const next = { ...current }
        delete next[conversationId]
        return next
      })
      setMessageSearchResults((current) => current?.filter((result) => (
        result.conversationType === 'group'
          ? result.groupId !== groupId
          : true
      )) ?? null)
      setActiveId((current) => current === conversationId ? '' : current)
      if (wasActive) {
        setTypingParticipant(null)
        setDraft('')
        setMobileChatOpen(false)
      }
      if (groupDialogRef.current?.id === groupId) setGroupDialog(null)
    }

    function handleGroupAdded() {
      refreshGroups().catch((requestError) => setError(requestError.message))
    }

    function handleGroupMembershipChanged(update) {
      if (typeof update?.groupId !== 'string') return
      if (groupDialogRef.current?.id === update.groupId) {
        loadGroupInfo(update.groupId).catch((requestError) => {
          setGroupManageError(requestError.message)
        })
      }
      refreshGroups().catch((requestError) => setError(requestError.message))
    }

    function handleGroupLeft(update) {
      removeGroupFromInbox(update?.groupId)
    }

    function handleProfileUpdated(profile) {
      if (
        typeof profile?.id !== 'string'
        || typeof profile.username !== 'string'
        || typeof profile.displayName !== 'string'
        || typeof profile.bio !== 'string'
        || !(profile.profilePictureUrl === null || typeof profile.profilePictureUrl === 'string')
      ) {
        return
      }
      applyProfileUpdate(profile)
    }

    function handleTypingStart(typing) {
      if (
        typing?.conversationId !== activeIdRef.current
        || typeof typing?.userId !== 'string'
        || typing.userId === userId
        || typeof typing?.username !== 'string'
      ) {
        return
      }
      setTypingParticipant({
        conversationId: typing.conversationId,
        userId: typing.userId,
        username: typing.username,
      })
    }

    function handleTypingStop(typing) {
      if (typing?.conversationId !== activeIdRef.current) return
      setTypingParticipant((current) => (
        current?.conversationId === typing.conversationId
          && current.userId === typing.userId
          ? null
          : current
      ))
    }

    function handleGroupTypingStart(typing) {
      const conversationId = `group:${typing?.groupId}`
      if (
        conversationId !== activeIdRef.current
        || typeof typing?.userId !== 'string'
        || typing.userId === userId
        || typeof typing?.username !== 'string'
      ) {
        return
      }
      setTypingParticipant({
        conversationId,
        userId: typing.userId,
        username: typing.username,
        displayName: typing.displayName || typing.username,
      })
    }

    function handleGroupTypingStop(typing) {
      const conversationId = `group:${typing?.groupId}`
      if (conversationId !== activeIdRef.current) return
      setTypingParticipant((current) => (
        current?.conversationId === conversationId
          && current.userId === typing.userId
          ? null
          : current
      ))
    }

    function handleSocketDisconnect() {
      if (typingTimerRef.current !== null) {
        clearTimeout(typingTimerRef.current)
        typingTimerRef.current = null
      }
      typingConversationRef.current = ''
      setTypingParticipant(null)
    }

    function handleSocketConnect() {
      setError((current) => (
        current === 'Real-time connection unavailable. Retrying your secure connection.'
          ? ''
          : current
      ))
      joinActiveConversation()
      joinAllGroupRooms()
      const pendingEvents = pendingReceiptEventsRef.current
      pendingReceiptEventsRef.current = []
      pendingEvents.forEach(({ eventName, payload }) => emitReceipt(eventName, payload))
      if (hasConnected) setSocketReconnectVersion((version) => version + 1)
      hasConnected = true
    }

    function handleUnreadChanged(update) {
      if (
        !['direct', 'group'].includes(update?.conversationType)
        || typeof update.conversationId !== 'string'
      ) {
        return
      }
      if (notificationRefreshTimerRef.current !== null) {
        clearTimeout(notificationRefreshTimerRef.current)
      }
      notificationRefreshTimerRef.current = setTimeout(() => {
        notificationRefreshTimerRef.current = null
        refreshNotificationSummary().catch((requestError) => {
          if (requestError.name !== 'AbortError') setError(requestError.message)
        })
      }, 180)
    }

    function handlePreferencesUpdated(preferences) {
      if (
        typeof preferences?.enabled === 'boolean'
        && typeof preferences?.showPreview === 'boolean'
      ) {
        setNotificationPreferences(preferences)
        setNotificationSettingsLoaded(true)
      }
    }

    function handleMuteUpdated(update) {
      if (
        !['direct', 'group'].includes(update?.conversationType)
        || typeof update.conversationId !== 'string'
        || typeof update.muted !== 'boolean'
      ) {
        return
      }
      const key = notificationConversationKey(update.conversationType, update.conversationId)
      setMutedConversationKeys((current) => (
        update.muted
          ? [...new Set([...current, key])]
          : current.filter((value) => value !== key)
      ))
    }

    socket.on('connect', handleSocketConnect)
    socket.on('message:new', handleMessage)
    socket.on('message:status', handleMessageStatus)
    socket.on('message:reactions', handleDirectReactionUpdate)
    socket.on('message:edited', handleDirectMessageEdited)
    socket.on('message:deleted', handleDirectMessageDeleted)
    socket.on('group:message:new', handleGroupMessage)
    socket.on('group:message:receipt', handleGroupReceipt)
    socket.on('group:message:reactions', handleGroupReactionUpdate)
    socket.on('group:message:edited', handleGroupMessageEdited)
    socket.on('group:message:deleted', handleGroupMessageDeleted)
    socket.on('group:added', handleGroupAdded)
    socket.on('group:left', handleGroupLeft)
    socket.on('group:removed', handleGroupLeft)
    socket.on('group:updated', handleGroupUpdated)
    socket.on('group:member-added', handleGroupMembershipChanged)
    socket.on('group:member-removed', handleGroupMembershipChanged)
    socket.on('group:admin-updated', handleGroupMembershipChanged)
    socket.on('profile:updated', handleProfileUpdated)
    socket.on('notifications:unread:changed', handleUnreadChanged)
    socket.on('notifications:preferences:updated', handlePreferencesUpdated)
    socket.on('notifications:mute:updated', handleMuteUpdated)
    socket.on('typing:start', handleTypingStart)
    socket.on('typing:stop', handleTypingStop)
    socket.on('group:typing:start', handleGroupTypingStart)
    socket.on('group:typing:stop', handleGroupTypingStop)
    socket.on('disconnect', handleSocketDisconnect)
    socket.on('session:expired', () => {
      setAuthMessage('Your session expired. Please sign in again.')
      clearNotificationState()
      setUser(null)
      setAuthStatus('signedOut')
    })
    socket.on('presence:update', ({ userId, online }) => {
      setContacts((current) => current.map((contact) => (
        contact.id === userId ? { ...contact, online } : contact
      )))
      setConversations((current) => current.map((conversation) => (
        conversation.participantId === userId ? { ...conversation, online } : conversation
      )))
    })
    socket.on('connect_error', async (socketError) => {
      if (['Session expired or invalid.', 'Authentication required.'].includes(socketError.message)) {
        try {
          const response = await apiFetch('auth/me')
          if (response.status === 401) {
            setAuthMessage('Your session expired. Please sign in again.')
            clearNotificationState()
            setUser(null)
            setAuthStatus('signedOut')
            return
          }
          await readApiResponse(response)
          setError('Real-time connection unavailable. Retrying your secure connection.')
        } catch {
          setError('Real-time connection unavailable. Check your connection and try again.')
        }
        return
      }

      setError('Real-time connection unavailable. Check that the chat server is running.')
    })

    return () => {
      socket.off('connect', handleSocketConnect)
      socket.off('message:new', handleMessage)
      socket.off('message:status', handleMessageStatus)
      socket.off('message:reactions', handleDirectReactionUpdate)
      socket.off('message:edited', handleDirectMessageEdited)
      socket.off('message:deleted', handleDirectMessageDeleted)
      socket.off('group:message:new', handleGroupMessage)
      socket.off('group:message:receipt', handleGroupReceipt)
      socket.off('group:message:reactions', handleGroupReactionUpdate)
      socket.off('group:message:edited', handleGroupMessageEdited)
      socket.off('group:message:deleted', handleGroupMessageDeleted)
      socket.off('group:added', handleGroupAdded)
      socket.off('group:left', handleGroupLeft)
      socket.off('group:removed', handleGroupLeft)
      socket.off('group:updated', handleGroupUpdated)
      socket.off('group:member-added', handleGroupMembershipChanged)
      socket.off('group:member-removed', handleGroupMembershipChanged)
      socket.off('group:admin-updated', handleGroupMembershipChanged)
      socket.off('profile:updated', handleProfileUpdated)
      socket.off('notifications:unread:changed', handleUnreadChanged)
      socket.off('notifications:preferences:updated', handlePreferencesUpdated)
      socket.off('notifications:mute:updated', handleMuteUpdated)
      socket.off('typing:start', handleTypingStart)
      socket.off('typing:stop', handleTypingStop)
      socket.off('group:typing:start', handleGroupTypingStart)
      socket.off('group:typing:stop', handleGroupTypingStop)
      socket.off('disconnect', handleSocketDisconnect)
      socket.disconnect()
      if (notificationRefreshTimerRef.current !== null) {
        clearTimeout(notificationRefreshTimerRef.current)
        notificationRefreshTimerRef.current = null
      }
      socketRef.current = null
      pendingReceiptEventsRef.current = []
    }
  }, [userId, setActiveId])

  useEffect(() => {
    if (!userId || !activeId) return undefined
    const controller = new AbortController()
    setIsLoadingMessages(true)
    const socket = socketRef.current
    const activeGroupId = groupIdFromConversationId(activeId)
    const aroundId = searchNavigation?.conversationId === activeId
      ? searchNavigation.messageId
      : ''
    if (socket?.connected) {
      if (activeGroupId) {
        socket.emit('group:join', { groupId: activeGroupId }, (result) => {
          if (result?.error) setError(result.error)
        })
      } else {
        socket.emit('conversation:join', { conversationId: activeId }, (result) => {
          if (result?.error) setError(result.error)
        })
      }
    }

    async function loadMessages() {
      try {
        const query = new URLSearchParams({ limit: '50' })
        if (aroundId) query.set('around', aroundId)
        const response = await apiFetch(
          activeGroupId
            ? `groups/${encodeURIComponent(activeGroupId)}/messages?${query}`
            : `conversations/${encodeURIComponent(activeId)}/messages?${query}`,
          { signal: controller.signal },
        )
        const result = await readApiResponse(response)
        const incomingMessageIds = result.messages
          .filter((message) => message.senderId !== userId && !message.deliveredAt)
          .map((message) => message.id)
        if (incomingMessageIds.length) {
          emitReceipt(
            activeGroupId ? 'group:message:delivered' : 'message:delivered',
            {
              ...(activeGroupId
                ? { groupId: activeGroupId }
                : { conversationId: activeId }),
              messageIds: incomingMessageIds,
            },
          )
        }
        setMessagesByConversation((current) => ({
          ...current,
          [activeId]: mergeMessages(current[activeId] || [], result.messages),
        }))
        setHistoryByConversation((current) => ({
          ...current,
          [activeId]: {
            hasMore: result.hasMore,
            nextCursor: result.nextCursor,
          },
        }))
      } catch (requestError) {
        if (requestError.name !== 'AbortError') setError(requestError.message)
      } finally {
        if (!controller.signal.aborted) setIsLoadingMessages(false)
      }
    }

    loadMessages()
    return () => controller.abort()
  }, [activeId, searchNavigation, userId, socketReconnectVersion])

  const mediaGalleryKey = `${activeId}:${mediaCategory}`
  const mediaGalleryRequestKey = `${mediaGalleryKey}:${mediaRefreshKey}`
  useEffect(() => {
    if (!userId || !activeId || conversationView !== 'media') return undefined

    const controller = new AbortController()
    const conversationId = activeId
    const groupId = groupIdFromConversationId(conversationId)
    const key = `${conversationId}:${mediaCategory}`
    const query = new URLSearchParams({
      category: mediaCategory,
      limit: '30',
    })
    async function loadMedia() {
      try {
        const path = groupId
          ? `groups/${encodeURIComponent(groupId)}/media`
          : `conversations/${encodeURIComponent(conversationId)}/media`
        const response = await apiFetch(`${path}?${query.toString()}`, {
          signal: controller.signal,
        })
        const result = await readApiResponse(response)
        if (controller.signal.aborted) return
        setMediaGallery({
          key,
          requestKey: mediaGalleryRequestKey,
          items: result.items,
          cursor: result.nextCursor || '',
          hasMore: result.hasMore,
        })
      } catch (requestError) {
        if (requestError.name !== 'AbortError') {
          setMediaGalleryError({
            requestKey: mediaGalleryRequestKey,
            message: requestError.message,
          })
        }
      }
    }

    loadMedia()
    return () => {
      controller.abort()
      mediaPageRequestRef.current?.abort()
      mediaPageRequestRef.current = null
    }
  }, [
    activeId,
    conversationView,
    mediaGalleryRequestKey,
    mediaCategory,
    mediaRefreshKey,
    userId,
  ])

  const activeMessagesForReceipts = messagesByConversation[activeId] || []
  const activeMessageCount = activeMessagesForReceipts.length
  const unreadIncomingMessageKey = userId
    ? activeMessagesForReceipts
        .filter((message) => message.senderId !== userId && !message.readAt)
        .map((message) => message.id)
        .join(',')
    : ''
  useEffect(() => {
    if (
      !userId
      || !activeId
      || isLoadingMessages
      || !isConversationVisible(activeId)
      || !unreadIncomingMessageKey
    ) {
      return
    }
    const messageIds = unreadIncomingMessageKey.split(',')
    for (let index = 0; index < messageIds.length; index += 100) {
      const activeGroupId = groupIdFromConversationId(activeId)
      emitReceipt(
        activeGroupId ? 'group:message:read' : 'message:read',
        {
          ...(activeGroupId
            ? { groupId: activeGroupId }
            : { conversationId: activeId }),
          messageIds: messageIds.slice(index, index + 100),
        },
      )
    }
  }, [
    activeId,
    activeMessageCount,
    isLoadingMessages,
    mobileChatOpen,
    socketReconnectVersion,
    unreadIncomingMessageKey,
    userId,
  ])

  useLayoutEffect(() => {
    const thread = threadRef.current
    if (!thread) return
    const preservedScroll = scrollPreservationRef.current
    if (preservedScroll?.conversationId === activeId) {
      thread.scrollTop = preservedScroll.scrollTop
        + (thread.scrollHeight - preservedScroll.scrollHeight)
      scrollPreservationRef.current = null
      return
    }
    if (preservedScroll) scrollPreservationRef.current = null
    thread.scrollTop = thread.scrollHeight
  }, [activeId, activeMessageCount])

  useEffect(() => {
    if (
      !searchNavigation
      || searchNavigation.conversationId !== activeId
      || isLoadingMessages
    ) {
      return
    }
    const target = threadRef.current?.querySelector(
      `[data-message-id="${searchNavigation.messageId}"]`,
    )
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' })
      setHighlightedMessageId(searchNavigation.messageId)
    }
  }, [activeId, activeMessageCount, isLoadingMessages, searchNavigation])

  async function authenticate(credentials, isRegistering) {
    let response
    try {
      response = await apiFetch(`auth/${isRegistering ? 'register' : 'login'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(credentials),
      })
    } catch {
      throw new Error('Unable to reach the server. Please try again.')
    }

    const result = await readApiResponse(response)
    setAuthMessage('')
    setError('')
    setUser(result.user)
    setAuthStatus('signedIn')
  }

  async function logout() {
    try {
      const response = await apiFetch('auth/logout', { method: 'POST' })
      if (!response.ok) throw new Error('Unable to sign out. Please try again.')
      socketRef.current?.disconnect()
      clearNotificationState()
      setUser(null)
      setAuthStatus('signedOut')
      setConversations([])
      setContacts([])
      setMessagesByConversation({})
      setHistoryByConversation({})
      setMessageSearchResults(null)
      setSearchNavigation(null)
      setGroupDialog(null)
      setGroupInfo(null)
      clearMessageActionState()
      setActiveId('')
      setProfileDialog(null)
      setIsEditingProfile(false)
      setProfilePictureSelection(null)
      setError('')
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  async function openProfile(userId) {
    setError('')
    setProfileError('')
    setIsEditingProfile(false)
    setProfilePictureSelection(null)
    try {
      const response = await apiFetch(`users/${encodeURIComponent(userId)}/profile`)
      const result = await readApiResponse(response)
      setProfileDialog(result.profile)
    } catch (requestError) {
      setError(requestError.message)
      setProfileDialog(null)
      setProfilePictureSelection(null)
    }
  }

  function editOwnProfile() {
    if (!profileDialog || profileDialog.id !== user.id) return
    setProfilePictureSelection(null)
    setProfileDraft({
      displayName: profileDialog.displayName,
      bio: profileDialog.bio,
    })
    setProfileError('')
    setIsEditingProfile(true)
  }

  async function saveProfile(event) {
    event.preventDefault()
    if (isSavingProfile || isUpdatingPicture || profilePictureSelection) return
    setProfileError('')
    setIsSavingProfile(true)
    try {
      const response = await apiFetch('users/me/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profileDraft),
      })
      const result = await readApiResponse(response)
      applyProfileUpdate(result.profile)
      setProfileDraft({
        displayName: result.profile.displayName,
        bio: result.profile.bio,
      })
      setIsEditingProfile(false)
      setProfilePictureSelection(null)
    } catch (requestError) {
      setProfileError(requestError.message)
    } finally {
      setIsSavingProfile(false)
    }
  }

  function selectProfilePicture(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    setProfileError('')
    const validationError = getImageFileError(file)
    if (validationError) {
      setProfileError(validationError)
      return
    }

    setProfilePictureSelection({
      file,
      previewUrl: URL.createObjectURL(file),
    })
  }

  async function uploadSelectedProfilePicture() {
    const selection = profilePictureSelection
    if (!selection || isUpdatingPicture || profilePictureUploadRef.current) return

    const formData = new FormData()
    formData.set('avatar', selection.file)
    const { xhr, promise } = uploadFormDataWithProgress(
      'users/me/profile-picture',
      formData,
      setProfilePictureUploadProgress,
    )
    profilePictureUploadRef.current = xhr
    setProfileError('')
    setIsUpdatingPicture(true)
    try {
      const result = await promise
      if (!result.profile) throw new Error('The server did not return the updated profile.')
      applyProfileUpdate(result.profile)
      setProfilePictureSelection((current) => (
        current?.file === selection.file ? null : current
      ))
    } catch (requestError) {
      setProfileError(requestError.message)
    } finally {
      if (profilePictureUploadRef.current === xhr) {
        profilePictureUploadRef.current = null
        setIsUpdatingPicture(false)
        setProfilePictureUploadProgress(0)
      }
    }
  }

  async function removeProfilePicture() {
    if (isUpdatingPicture || isSavingProfile || profilePictureUploadRef.current) return
    setProfileError('')
    setIsUpdatingPicture(true)
    try {
      const response = await apiFetch('users/me/profile-picture', { method: 'DELETE' })
      const result = await readApiResponse(response)
      applyProfileUpdate(result.profile)
    } catch (requestError) {
      setProfileError(requestError.message)
    } finally {
      setIsUpdatingPicture(false)
    }
  }

  async function openContactPicker() {
    setIsContactPickerOpen(true)
    setContactError('')
    try {
      const response = await apiFetch('users')
      const result = await readApiResponse(response)
      setContacts(result.users)
    } catch (requestError) {
      setContactError(requestError.message)
    }
  }

  async function openGroupCreation() {
    setGroupCreationError('')
    setIsGroupCreationOpen(true)
    try {
      const response = await apiFetch('users')
      const result = await readApiResponse(response)
      setContacts(result.users)
    } catch (requestError) {
      setGroupCreationError(requestError.message)
    }
  }

  async function openConversation(participantId) {
    setError('')
    try {
      const response = await apiFetch('conversations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ participantId }),
      })
      const result = await readApiResponse(response)
      stopTyping()
      if (activeId !== result.conversationId) setTypingParticipant(null)
      if (activeId !== result.conversationId) clearMessageActionState()
      setActiveId(result.conversationId)
      setIsContactPickerOpen(false)
      setMobileChatOpen(true)

      const [conversationResponse, userResponse] = await Promise.all([
        apiFetch('conversations'),
        apiFetch('users'),
      ])
      const [conversationResult, userResult] = await Promise.all([
        readApiResponse(conversationResponse),
        readApiResponse(userResponse),
      ])
      setConversations((current) => sortConversations([
        ...conversationResult.conversations.map((conversation) => ({
          ...conversation,
          type: 'direct',
        })),
        ...current.filter((conversation) => conversation.type === 'group'),
      ]))
      setContacts(userResult.users)
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  async function createGroup(event) {
    event.preventDefault()
    setGroupCreationError('')
    if (selectedGroupMemberIds.length < 2) {
      setGroupCreationError('Choose at least two people to create a group.')
      return
    }

    setIsCreatingGroup(true)
    let createdGroup
    try {
      const response = await apiFetch('groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: groupNameDraft,
          memberIds: selectedGroupMemberIds,
        }),
      })
      const result = await readApiResponse(response)
      createdGroup = result.group

      if (groupPictureFile) {
        try {
          const formData = new FormData()
          formData.set('picture', groupPictureFile)
          const pictureResponse = await apiFetch(
            `groups/${encodeURIComponent(createdGroup.id)}/picture`,
            { method: 'POST', body: formData },
          )
          await readApiResponse(pictureResponse)
        } catch (pictureError) {
          setError(`Group created, but its picture could not be uploaded: ${pictureError.message}`)
        }
      }

      await refreshGroups()
      const conversationId = `group:${createdGroup.id}`
      stopTyping()
      clearMessageActionState()
      setActiveId(conversationId)
      setTypingParticipant(null)
      setDraft('')
      setMobileChatOpen(true)
      setIsGroupCreationOpen(false)
      setGroupNameDraft('')
      setSelectedGroupMemberIds([])
      setGroupPictureFile(null)
      setIsContactPickerOpen(false)
    } catch (requestError) {
      if (!createdGroup) setGroupCreationError(requestError.message)
      else {
        setError(`Group created, but the conversation list could not be refreshed: ${requestError.message}`)
        setConversations((current) => sortConversations([
          ...current.filter((conversation) => conversation.id !== `group:${createdGroup.id}`),
          groupConversation(createdGroup),
        ]))
        stopTyping()
        clearMessageActionState()
        setActiveId(`group:${createdGroup.id}`)
        setMobileChatOpen(true)
        setIsGroupCreationOpen(false)
        setGroupNameDraft('')
        setSelectedGroupMemberIds([])
        setGroupPictureFile(null)
      }
    } finally {
      setIsCreatingGroup(false)
    }
  }

  function openGroupInfo(group) {
    setGroupManageError('')
    setGroupDialog({ id: group.groupId })
    setGroupInfo(null)
    setGroupInfoCursor('')
    setSelectedAddMemberIds([])
    loadGroupInfo(group.groupId).catch((requestError) => {
      setGroupManageError(requestError.message)
    })
    apiFetch('users')
      .then(readApiResponse)
      .then((result) => setContacts(result.users))
      .catch((requestError) => setGroupManageError(requestError.message))
  }

  async function saveGroupName(event) {
    event.preventDefault()
    if (!groupDialog) return
    setGroupManageError('')
    setIsUpdatingGroup(true)
    try {
      const response = await apiFetch(`groups/${encodeURIComponent(groupDialog.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: groupNameEdit }),
      })
      await readApiResponse(response)
      await Promise.all([loadGroupInfo(groupDialog.id), refreshGroups()])
    } catch (requestError) {
      setGroupManageError(requestError.message)
    } finally {
      setIsUpdatingGroup(false)
    }
  }

  async function updateGroupPicture(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || !groupDialog) return
    setGroupManageError('')
    setIsUpdatingGroup(true)
    try {
      const formData = new FormData()
      formData.set('picture', file)
      const response = await apiFetch(
        `groups/${encodeURIComponent(groupDialog.id)}/picture`,
        { method: 'POST', body: formData },
      )
      await readApiResponse(response)
      await Promise.all([loadGroupInfo(groupDialog.id), refreshGroups()])
    } catch (requestError) {
      setGroupManageError(requestError.message)
    } finally {
      setIsUpdatingGroup(false)
    }
  }

  async function removeGroupPicture() {
    if (!groupDialog) return
    setGroupManageError('')
    setIsUpdatingGroup(true)
    try {
      const response = await apiFetch(
        `groups/${encodeURIComponent(groupDialog.id)}/picture`,
        { method: 'DELETE' },
      )
      await readApiResponse(response)
      await Promise.all([loadGroupInfo(groupDialog.id), refreshGroups()])
    } catch (requestError) {
      setGroupManageError(requestError.message)
    } finally {
      setIsUpdatingGroup(false)
    }
  }

  async function addGroupMembers(event) {
    event.preventDefault()
    if (!groupDialog || !selectedAddMemberIds.length) return
    setGroupManageError('')
    setIsUpdatingGroup(true)
    try {
      const response = await apiFetch(
        `groups/${encodeURIComponent(groupDialog.id)}/members`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ memberIds: selectedAddMemberIds }),
        },
      )
      await readApiResponse(response)
      setSelectedAddMemberIds([])
      await Promise.all([loadGroupInfo(groupDialog.id), refreshGroups()])
    } catch (requestError) {
      setGroupManageError(requestError.message)
    } finally {
      setIsUpdatingGroup(false)
    }
  }

  async function removeGroupMember(memberId) {
    if (!groupDialog) return
    setGroupManageError('')
    setIsUpdatingGroup(true)
    try {
      const response = await apiFetch(
        `groups/${encodeURIComponent(groupDialog.id)}/members/${encodeURIComponent(memberId)}`,
        { method: 'DELETE' },
      )
      await readApiResponse(response)
      await Promise.all([loadGroupInfo(groupDialog.id), refreshGroups()])
    } catch (requestError) {
      setGroupManageError(requestError.message)
    } finally {
      setIsUpdatingGroup(false)
    }
  }

  async function leaveGroup() {
    if (!groupDialog) return
    setGroupManageError('')
    setIsUpdatingGroup(true)
    try {
      const response = await apiFetch(
        `groups/${encodeURIComponent(groupDialog.id)}/leave`,
        { method: 'POST' },
      )
      await readApiResponse(response)
      setGroupDialog(null)
      setGroupInfo(null)
      await refreshGroups()
      if (activeIdRef.current === `group:${groupDialog.id}`) clearMessageActionState()
      setActiveId((current) => current === `group:${groupDialog.id}` ? '' : current)
    } catch (requestError) {
      setGroupManageError(requestError.message)
    } finally {
      setIsUpdatingGroup(false)
    }
  }

  async function loadMoreGroupMembers() {
    if (!groupDialog || !groupInfoCursor) return
    try {
      await loadGroupInfo(groupDialog.id, groupInfoCursor, true)
    } catch (requestError) {
      setGroupManageError(requestError.message)
    }
  }

  function sendMessage(event) {
    event.preventDefault()
    const content = draft.trim()
    const socket = socketRef.current
    if (!content || !activeId || isSending || isUploadingAttachment || selectedImageAttachment) return
    if (content.length > 4000) {
      setError('Messages can be up to 4000 characters.')
      return
    }
    if (!socket?.connected) {
      setError('The real-time connection is not available. Please try again.')
      return
    }

    setError('')
    setIsSending(true)
    stopTyping(activeId)
    const activeGroupId = groupIdFromConversationId(activeId)
    socket.emit(
      activeGroupId ? 'group:message:send' : 'message:send',
      activeGroupId
        ? { groupId: activeGroupId, content }
        : { conversationId: activeId, content },
      (result) => {
      setIsSending(false)
      if (result?.error) {
        setError(result.error)
        return
      }
      if (result?.message) {
        setMessagesByConversation((current) => ({
          ...current,
          [activeId]: mergeMessages(current[activeId] || [], [result.message]),
        }))
        setConversations((current) => current.map((conversation) => (
          conversation.id === activeId
            ? {
                ...conversation,
                lastMessage: result.message.content,
                lastMessageAt: result.message.createdAt,
              }
            : conversation
        )))
        setDraft('')
      }
    })
  }

  function emitMessageAction(eventName, payload, onSuccess) {
    const socket = socketRef.current
    if (!socket?.connected) {
      setError('The real-time connection is not available. Please try again.')
      return
    }
    setError('')
    setPendingMessageActionId(payload.messageId)
    socket.emit(eventName, payload, (result) => {
      setPendingMessageActionId((current) => (
        current === payload.messageId ? '' : current
      ))
      if (result?.error) {
        setError(result.error)
        return
      }
      onSuccess?.(result)
    })
  }

  function messageActionPayload(messageId, extra = {}) {
    const groupId = groupIdFromConversationId(activeId)
    return groupId
      ? { groupId, messageId, ...extra }
      : { conversationId: activeId, messageId, ...extra }
  }

  function toggleMessageReaction(message, emoji) {
    const groupId = groupIdFromConversationId(activeId)
    const currentReaction = message.reactions?.find((reaction) => reaction.emoji === emoji)
    const hasReacted = currentReaction?.users.some((reactor) => reactor.id === userId)
    const action = hasReacted ? 'reaction:remove' : 'reaction:set'
    const eventName = groupId
      ? `group:message:${action}`
      : `message:${action}`
    emitMessageAction(
      eventName,
      messageActionPayload(message.id, hasReacted ? {} : { emoji }),
      () => setReactionPickerMessageId(''),
    )
  }

  function beginMessageEdit(message) {
    setReactionPickerMessageId('')
    setMessageActionsMessageId('')
    setEditingMessage({
      conversationId: activeId,
      messageId: message.id,
      content: message.content || '',
    })
    setError('')
  }

  function saveMessageEdit(event) {
    event.preventDefault()
    if (!editingMessage || editingMessage.conversationId !== activeId) return
    const content = editingMessage.content.trim()
    if (!content || content.length > 4000) {
      setError('Edited messages must contain 1–4000 characters.')
      return
    }
    const groupId = groupIdFromConversationId(activeId)
    emitMessageAction(
      groupId ? 'group:message:edit' : 'message:edit',
      messageActionPayload(editingMessage.messageId, { content }),
      () => setEditingMessage(null),
    )
  }

  function confirmMessageDeletion() {
    if (!deleteDialog || deleteDialog.conversationId !== activeId) return
    const groupId = groupIdFromConversationId(activeId)
    const eventName = groupId
      ? `group:message:delete:${deleteDialog.scope}`
      : `message:delete:${deleteDialog.scope}`
    emitMessageAction(
      eventName,
      messageActionPayload(deleteDialog.messageId),
      () => {
        setDeleteDialog(null)
        setMessageActionsMessageId('')
      },
    )
  }

  async function deleteGalleryAttachment() {
    if (!mediaDeleteDialog || pendingMediaDeletionId) return
    const attachment = mediaDeleteDialog
    setMediaDeleteError('')
    setPendingMediaDeletionId(attachment.id)
    try {
      const response = await apiFetch(
        `attachments/${encodeURIComponent(attachment.id)}`,
        { method: 'DELETE' },
      )
      const result = await readApiResponse(response)
      if (!result.ok) throw new Error('The attachment was not deleted.')
      setMediaGallery((current) => ({
        ...current,
        items: current.items.filter((item) => item.id !== attachment.id),
      }))
      setMediaDeleteDialog(null)
    } catch (requestError) {
      setMediaDeleteError(requestError.message)
    } finally {
      setPendingMediaDeletionId('')
    }
  }

  async function loadOlderMedia() {
    const conversationId = activeId
    const key = `${conversationId}:${mediaCategory}`
    if (
      !conversationId
      || mediaGallery.key !== key
      || !mediaGallery.cursor
      || isLoadingMoreMedia
    ) {
      return
    }

    const groupId = groupIdFromConversationId(conversationId)
    const query = new URLSearchParams({
      category: mediaCategory,
      limit: '30',
      before: mediaGallery.cursor,
    })
    const path = groupId
      ? `groups/${encodeURIComponent(groupId)}/media`
      : `conversations/${encodeURIComponent(conversationId)}/media`
    const controller = new AbortController()
    mediaPageRequestRef.current?.abort()
    mediaPageRequestRef.current = controller
    setLoadingMoreMediaKey(key)
    setMediaGalleryError({ requestKey: mediaGalleryRequestKey, message: '' })

    try {
      const response = await apiFetch(`${path}?${query.toString()}`, {
        signal: controller.signal,
      })
      const result = await readApiResponse(response)
      if (activeIdRef.current !== conversationId || !mediaGalleryOpenRef.current) return
      setMediaGallery((current) => {
        if (current.key !== key) return current
        const byId = new Map(current.items.map((item) => [item.id, item]))
        result.items.forEach((item) => byId.set(item.id, item))
        return {
          ...current,
          items: [...byId.values()],
          cursor: result.nextCursor || '',
          hasMore: result.hasMore,
        }
      })
    } catch (requestError) {
      if (requestError.name !== 'AbortError') {
        setMediaGalleryError({
          requestKey: mediaGalleryRequestKey,
          message: requestError.message,
        })
      }
    } finally {
      if (mediaPageRequestRef.current === controller) {
        mediaPageRequestRef.current = null
      }
      setLoadingMoreMediaKey((current) => current === key ? '' : current)
    }
  }

  async function sendAttachment(file) {
    if (!file || !activeId || uploadRequestRef.current) return
    const conversationId = activeId
    const groupId = groupIdFromConversationId(conversationId)
    const fileName = typeof file.name === 'string' ? file.name.toLowerCase() : ''
    const extension = fileName.slice(fileName.lastIndexOf('.'))
    const isImage = Boolean(IMAGE_MIME_TYPES_BY_EXTENSION[extension])
    const isVideo = Boolean(VIDEO_MIME_TYPES_BY_EXTENSION[extension])
    const isDocument = Boolean(DOCUMENT_MIME_TYPES_BY_EXTENSION[extension])
    const validationError = getAttachmentFileError(file)
    if (validationError) {
      setError(validationError)
      return
    }
    if (!isImage && !isVideo && !isDocument) return

    const formData = new FormData()
    formData.append('attachment', file)
    const { xhr, promise } = uploadFormDataWithProgress(
      groupId
        ? `groups/${encodeURIComponent(groupId)}/attachments`
        : `conversations/${encodeURIComponent(conversationId)}/attachments`,
      formData,
      setAttachmentUploadProgress,
    )
    const upload = { xhr, conversationId, userId }
    uploadRequestRef.current = upload
    setError('')
    setIsUploadingAttachment(true)
    setAttachmentUploadProgress(0)
    stopTyping(conversationId)

    try {
      const result = await promise
      if (!result.message) throw new Error('The server did not return the saved attachment message.')
      setMessagesByConversation((current) => ({
        ...current,
        [conversationId]: mergeMessages(
          current[conversationId] || [],
          [result.message],
        ),
      }))
      setConversations((current) => sortConversations(current.map((conversation) => (
        conversation.id === conversationId
          ? {
              ...conversation,
              lastMessage: messagePreview(result.message),
              lastMessageAt: result.message.createdAt,
            }
          : conversation
      ))))
      if (isImage) {
        setSelectedImageAttachment((current) => (
          current?.file === file ? null : current
        ))
      }
    } catch (requestError) {
      if (requestError.name !== 'AbortError' && activeIdRef.current === conversationId) {
        setError(requestError.message)
      }
    } finally {
      if (uploadRequestRef.current === upload) {
        uploadRequestRef.current = null
        setIsUploadingAttachment(false)
        setAttachmentUploadProgress(0)
      }
    }
  }

  function handleAttachmentSelection(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    const validationError = getAttachmentFileError(file)
    if (validationError) {
      setError(validationError)
      return
    }

    setError('')
    const fileName = file.name.toLowerCase()
    const extension = fileName.slice(fileName.lastIndexOf('.'))
    if (IMAGE_MIME_TYPES_BY_EXTENSION[extension]) {
      setSelectedImageAttachment({
        file,
        previewUrl: URL.createObjectURL(file),
      })
      return
    }
    sendAttachment(file)
  }

  async function searchMessages(event) {
    event.preventDefault()
    const queryText = messageSearchTerm.trim()
    if (queryText.length < 2 || queryText.length > 200) {
      setMessageSearchError('Enter between 2 and 200 characters to search messages.')
      return
    }

    const query = new URLSearchParams({ q: queryText })
    if (messageSearchScope === 'active' && activeId) {
      const activeGroupId = groupIdFromConversationId(activeId)
      query.set(activeGroupId ? 'groupId' : 'conversationId', activeGroupId || activeId)
    }
    setMessageSearchError('')
    setMessageSearchResults([])
    setIsSearchingMessages(true)
    try {
      const response = await apiFetch(`messages/search?${query}`)
      const result = await readApiResponse(response)
      if (!Array.isArray(result.results)) {
        throw new Error('The server returned invalid message search results.')
      }
      setMessageSearchResults(result.results)
    } catch (requestError) {
      setMessageSearchError(requestError.message)
    } finally {
      setIsSearchingMessages(false)
    }
  }

  function openSearchResult(result) {
    const conversationId = result.conversationType === 'group'
      ? `group:${result.groupId}`
      : result.conversationId
    if (!conversations.some((conversation) => conversation.id === conversationId)) {
      setMessageSearchError('That conversation is no longer available.')
      return
    }

    stopTyping()
    if (activeId !== conversationId) clearMessageActionState()
    setTypingParticipant(null)
    setDraft('')
    setMessageSearchResults(null)
    setMessageSearchError('')
    setHighlightedMessageId('')
    setMessagesByConversation((current) => ({ ...current, [conversationId]: [] }))
    setHistoryByConversation((current) => ({
      ...current,
      [conversationId]: { hasMore: false, nextCursor: null },
    }))
    setSearchNavigation({ conversationId, messageId: result.messageId })
    setActiveId(conversationId)
    setMobileChatOpen(true)
    setError('')
  }

  async function loadOlderMessages() {
    const conversationId = activeId
    const page = historyByConversation[conversationId]
    if (!page?.hasMore || !page.nextCursor || isLoadingOlderMessages) return

    const activeGroupId = groupIdFromConversationId(conversationId)
    const thread = threadRef.current
    scrollPreservationRef.current = thread
      ? {
          conversationId,
          scrollHeight: thread.scrollHeight,
          scrollTop: thread.scrollTop,
        }
      : null
    setIsLoadingOlderMessages(true)
    setError('')
    try {
      const query = new URLSearchParams({
        limit: '50',
        before: page.nextCursor,
      })
      const response = await apiFetch(
        activeGroupId
          ? `groups/${encodeURIComponent(activeGroupId)}/messages?${query}`
          : `conversations/${encodeURIComponent(conversationId)}/messages?${query}`,
      )
      const result = await readApiResponse(response)
      const incomingMessageIds = result.messages
        .filter((message) => message.senderId !== userId && !message.deliveredAt)
        .map((message) => message.id)
      if (incomingMessageIds.length) {
        emitReceipt(
          activeGroupId ? 'group:message:delivered' : 'message:delivered',
          {
            ...(activeGroupId
              ? { groupId: activeGroupId }
              : { conversationId }),
            messageIds: incomingMessageIds,
          },
        )
      }
      setMessagesByConversation((current) => ({
        ...current,
        [conversationId]: mergeMessages(
          current[conversationId] || [],
          result.messages,
        ),
      }))
      setHistoryByConversation((current) => ({
        ...current,
        [conversationId]: {
          hasMore: result.hasMore,
          nextCursor: result.nextCursor,
        },
      }))
    } catch (requestError) {
      scrollPreservationRef.current = null
      setError(requestError.message)
    } finally {
      setIsLoadingOlderMessages(false)
    }
  }

  if (authStatus === 'checking') {
    return <main className="login-page"><p className="login-loading">Checking your session…</p></main>
  }

  if (authStatus !== 'signedIn' || !user) {
    return <Login onLogin={authenticate} message={authMessage} />
  }

  const activeConversation = conversations.find((conversation) => conversation.id === activeId)
  const activeMessages = messagesByConversation[activeId] || []
  const activeMediaItems = mediaGallery.key === mediaGalleryKey ? mediaGallery.items : []
  const activeMediaError = mediaGalleryError.requestKey === mediaGalleryRequestKey
    ? mediaGalleryError.message
    : ''
  const isLoadingMedia = conversationView === 'media'
    && mediaGallery.requestKey !== mediaGalleryRequestKey
    && !activeMediaError
  const isLoadingMoreMedia = loadingMoreMediaKey === mediaGalleryKey
  const activeNotificationKey = activeConversation
    ? notificationConversationKey(
        activeConversation.type === 'group' ? 'group' : 'direct',
        activeConversation.type === 'group'
          ? activeConversation.groupId
          : activeConversation.id,
      )
    : ''
  const isActiveConversationMuted = mutedConversationKeys.includes(activeNotificationKey)
  const visibleConversations = conversations.filter((conversation) =>
    `${conversation.name || conversation.participantDisplayName || ''} ${conversation.participantUsername || ''}`
      .toLowerCase()
      .includes(search.toLowerCase()),
  )
  const availableGroupContacts = groupInfo
    ? contacts.filter((contact) => !groupInfo.members.some((member) => member.id === contact.id))
    : contacts
  const totalUnreadCount = Object.values(unreadCounts).reduce((total, count) => total + count, 0)

  function getUnreadCount(conversation) {
    const type = conversation.type === 'group' ? 'group' : 'direct'
    const id = type === 'group'
      ? groupIdFromConversationId(conversation.id)
      : conversation.id
    return unreadCounts[notificationConversationKey(type, id)] || 0
  }

  return (
    <main className="app-shell">
      <section className={`inbox-panel${mobileChatOpen ? ' inbox-panel--hidden' : ''}`} aria-label="Messages">
        <header className="inbox-heading">
          <div>
            <h1>Messages</h1>
            <button
              className="current-user-profile"
              type="button"
              aria-label="View and edit your profile"
              onClick={() => openProfile(user.id)}
            >
              <Avatar
                name={user.displayName || user.username}
                size="tiny"
                profilePictureUrl={user.profilePictureUrl}
              />
              <span> @{user.username} · Your profile</span>
            </button>
          </div>
          <div className="inbox-actions">
            <button
              className="icon-button"
              type="button"
              aria-label="Notification settings"
              title="Notification settings"
              onClick={() => setNotificationSettingsOpen(true)}
            >
              <span className="notification-settings-icon">
                <Icon name="bell" size={20} />
                {totalUnreadCount > 0 && (
                  <span className="notification-total-badge">
                    {totalUnreadCount > 99 ? '99+' : totalUnreadCount}
                  </span>
                )}
              </span>
            </button>
            <button
              className="icon-button theme-toggle"
              type="button"
              aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
              title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
              onClick={() => setTheme((current) => (current === 'dark' ? 'light' : 'dark'))}
            >
              <span aria-hidden="true">{theme === 'dark' ? '☼' : '◐'}</span>
            </button>
            <button
              className="icon-button"
              type="button"
              aria-label="Start a conversation"
              title="Start a conversation"
              onClick={openContactPicker}
            >
              <Icon name="plus" size={23} />
            </button>
            <button
              className="icon-button"
              type="button"
              aria-label="Create a group"
              title="Create a group"
              onClick={openGroupCreation}
            >
              <Icon name="group" size={21} />
            </button>
            <button className="logout-button" type="button" onClick={logout}>Sign out</button>
          </div>
        </header>
        <label className="search-box">
          <Icon name="search" size={18} />
          <input
            type="search"
            placeholder="Search conversations"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          {search && (
            <button type="button" aria-label="Clear search" onClick={() => setSearch('')}>
              <Icon name="close" size={16} />
            </button>
          )}
        </label>

        <form className="message-search-form" onSubmit={searchMessages}>
          <label className="message-search-input">
            <Icon name="search" size={17} />
            <input
              type="search"
              placeholder="Search messages"
              value={messageSearchTerm}
              minLength={2}
              maxLength={200}
              onChange={(event) => setMessageSearchTerm(event.target.value)}
            />
          </label>
          <div className="message-search-controls">
            <select
              aria-label="Message search scope"
              value={messageSearchScope}
              onChange={(event) => setMessageSearchScope(event.target.value)}
            >
              <option value="all">All conversations</option>
              <option value="active" disabled={!activeId}>Current conversation</option>
            </select>
            <button type="submit" disabled={isSearchingMessages || messageSearchTerm.trim().length < 2}>
              {isSearchingMessages ? 'Searching…' : 'Search'}
            </button>
            {(messageSearchResults !== null || messageSearchError) && (
              <button
                className="message-search-clear"
                type="button"
                aria-label="Clear message search results"
                onClick={() => {
                  setMessageSearchResults(null)
                  setMessageSearchError('')
                }}
              >
                <Icon name="close" size={15} />
              </button>
            )}
          </div>
          {messageSearchError && <p className="message-search-error" role="alert">{messageSearchError}</p>}
        </form>

        <div className={`conversation-list${messageSearchResults !== null ? ' conversation-list--results' : ''}`}>
          {messageSearchResults !== null ? (
            <>
              {isSearchingMessages && <p className="message-search-status" role="status">Searching messages…</p>}
              {!isSearchingMessages && messageSearchResults.length === 0 && !messageSearchError && (
                <p className="message-search-status">No messages matched your search.</p>
              )}
              {messageSearchResults.map((result) => {
                const conversationId = result.conversationType === 'group'
                  ? `group:${result.groupId}`
                  : result.conversationId
                const conversation = conversations.find((item) => item.id === conversationId)
                const conversationName = conversation?.name
                  || conversation?.participantDisplayName
                  || conversation?.participantUsername
                  || 'Conversation'
                return (
                  <button
                    className="message-search-result"
                    type="button"
                    key={`${result.conversationType}:${result.messageId}`}
                    onClick={() => openSearchResult(result)}
                  >
                    <span className="message-search-result-heading">
                      <strong>{result.senderDisplayName || result.senderUsername}</strong>
                      <time>{formatTime(result.createdAt)}</time>
                    </span>
                    <span className="message-search-result-conversation">{conversationName}</span>
                    <span className="message-search-result-content">{result.content}</span>
                  </button>
                )
              })}
            </>
          ) : (
            <>
              {isLoadingChats && visibleConversations.length === 0 && (
                <div className="conversation-skeleton-list" role="status" aria-label="Loading conversations">
                  {Array.from({ length: 5 }, (_, index) => (
                    <div className="conversation-skeleton" key={`conversation-skeleton-${index}`}>
                      <span className="skeleton-shape conversation-skeleton-avatar" />
                      <span className="conversation-skeleton-copy">
                        <span className="skeleton-shape conversation-skeleton-name" />
                        <span className="skeleton-shape conversation-skeleton-preview" />
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {visibleConversations.map((conversation) => (
            <button
              className={`conversation-row${conversation.id === activeId ? ' conversation-row--active' : ''}`}
              type="button"
              key={conversation.id}
              onClick={() => {
                stopTyping()
                setSearchNavigation(null)
                if (activeId !== conversation.id) clearMessageActionState()
                if (activeId !== conversation.id) setTypingParticipant(null)
                setActiveId(conversation.id)
                setMobileChatOpen(true)
                setDraft('')
                setError('')
              }}
            >
              <Avatar
                name={conversation.name || conversation.participantDisplayName || conversation.participantUsername}
                size="large"
                online={conversation.type !== 'group' && conversation.online}
                profilePictureUrl={conversation.participantProfilePictureUrl}
              />
              <span className="conversation-copy">
                <span className="conversation-name">
                  {conversation.name || conversation.participantDisplayName || conversation.participantUsername}
                </span>
                <span className="conversation-preview">
                  {conversation.lastMessage
                    || (conversation.type === 'group'
                      ? `${conversation.memberCount} members`
                      : 'Start a conversation')}
                  {conversation.lastMessageAt && (
                    <span className="preview-separator"> · {formatTime(conversation.lastMessageAt)}</span>
                  )}
                </span>
              </span>
              {getUnreadCount(conversation) > 0 && (
                <span className="conversation-unread-badge" aria-label={`${getUnreadCount(conversation)} unread messages`}>
                  {getUnreadCount(conversation) > 99 ? '99+' : getUnreadCount(conversation)}
                </span>
              )}
            </button>
              ))}
              {!isLoadingChats && visibleConversations.length === 0 && (
                <div className="empty-search">
                  {conversations.length
                    ? 'No conversations match your search.'
                    : 'No conversations yet. Start one with another registered user.'}
                </div>
              )}
            </>
          )}
        </div>
      </section>

      {activeConversation ? (
        <section
          className={`chat-panel${mobileChatOpen ? ' chat-panel--visible' : ''}`}
          aria-label={activeConversation.type === 'group'
            ? `Group chat ${activeConversation.name}`
            : `Chat with ${activeConversation.participantUsername}`}
        >
          <header className="chat-header">
            <button
              className="icon-button mobile-back"
              type="button"
              aria-label="Back to conversations"
              onClick={() => {
                stopTyping()
                setTypingParticipant(null)
                setMobileChatOpen(false)
              }}
            >
              <Icon name="back" />
            </button>
            {activeConversation.type === 'group' ? (
              <button
                className="chat-profile-button"
                type="button"
                aria-label={`View ${activeConversation.name} group information`}
                onClick={() => openGroupInfo(activeConversation)}
              >
                <Avatar
                  name={activeConversation.name}
                  profilePictureUrl={activeConversation.participantProfilePictureUrl}
                />
                <span className="chat-contact">
                  <strong>{activeConversation.name}</strong>
                  <span>{activeConversation.memberCount} members · Group chat</span>
                </span>
              </button>
            ) : (
              <button
                className="chat-profile-button"
                type="button"
                aria-label={`View @${activeConversation.participantUsername}'s profile`}
                onClick={() => openProfile(activeConversation.participantId)}
              >
                <Avatar
                  name={activeConversation.participantDisplayName || activeConversation.participantUsername}
                  online={activeConversation.online}
                  profilePictureUrl={activeConversation.participantProfilePictureUrl}
                />
                <span className="chat-contact">
                  <strong>
                    {activeConversation.participantDisplayName || activeConversation.participantUsername}
                  </strong>
                  <span>
                    @{activeConversation.participantUsername} · {activeConversation.online ? 'Online' : 'Offline'}
                  </span>
                </span>
              </button>
            )}
            <button
              className={`conversation-mute-button${isActiveConversationMuted ? ' conversation-mute-button--muted' : ''}`}
              type="button"
              aria-label={`${isActiveConversationMuted ? 'Unmute' : 'Mute'} notifications for this conversation`}
              title={`${isActiveConversationMuted ? 'Unmute' : 'Mute'} notifications`}
              onClick={() => toggleConversationMute(activeConversation)}
            >
              <Icon name="bell" size={19} />
            </button>
          </header>

          <div className="conversation-view-tabs" role="tablist" aria-label="Conversation content">
            <button
              id="conversation-messages-tab"
              type="button"
              role="tab"
              aria-selected={conversationView === 'messages'}
              aria-controls="conversation-messages-panel"
              className={conversationView === 'messages' ? 'conversation-view-tab conversation-view-tab--active' : 'conversation-view-tab'}
              onClick={() => setConversationView('messages')}
            >
              Messages
            </button>
            <button
              id="conversation-media-tab"
              type="button"
              role="tab"
              aria-selected={conversationView === 'media'}
              aria-controls="conversation-media-panel"
              className={conversationView === 'media' ? 'conversation-view-tab conversation-view-tab--active' : 'conversation-view-tab'}
              onClick={() => setConversationView('media')}
            >
              Media
            </button>
          </div>

          {conversationView === 'media' ? (
            <div
              className="media-gallery-panel"
              id="conversation-media-panel"
              role="tabpanel"
              aria-labelledby="conversation-media-tab"
            >
              <div className="media-gallery-categories" role="tablist" aria-label="Media categories">
                {[
                  ['photos', 'Photos'],
                  ['videos', 'Videos'],
                  ['documents', 'Documents'],
                ].map(([category, label]) => (
                  <button
                    key={category}
                    type="button"
                    role="tab"
                    aria-selected={mediaCategory === category}
                    className={mediaCategory === category
                      ? 'media-gallery-category media-gallery-category--active'
                      : 'media-gallery-category'}
                    onClick={() => setMediaCategory(category)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="media-gallery-scroll">
                {isLoadingMedia && activeMediaItems.length === 0 && (
                  <div className="media-gallery-grid" role="status" aria-label="Loading shared media">
                    {Array.from({ length: 6 }, (_, index) => (
                      <span className="skeleton-shape media-gallery-skeleton" key={`media-skeleton-${index}`} />
                    ))}
                  </div>
                )}
                {activeMediaError && (
                  <div className="media-gallery-message" role="alert">
                    <span>{activeMediaError}</span>
                    <button
                      className="message-action-button"
                      type="button"
                      onClick={() => setMediaRefreshKey((current) => current + 1)}
                    >
                      Retry
                    </button>
                  </div>
                )}
                {!isLoadingMedia && !activeMediaError && activeMediaItems.length === 0 && (
                  <p className="media-gallery-empty">
                    {mediaCategory === 'photos'
                      ? 'No photos shared in this conversation yet.'
                      : mediaCategory === 'videos'
                        ? 'No videos shared in this conversation yet.'
                        : 'No documents shared in this conversation yet.'}
                  </p>
                )}
                {mediaCategory === 'photos' && activeMediaItems.length > 0 && (
                  <div className="media-gallery-grid">
                    {activeMediaItems.map((item) => (
                      <div className="media-gallery-photo-card" key={item.id}>
                        <GalleryPhoto
                          item={item}
                          onOpen={(photo) => {
                            setMediaViewerError('')
                            setMediaViewer(photo)
                          }}
                        />
                        {item.canDelete && (
                          <button
                            className="media-gallery-delete-button"
                            type="button"
                            aria-label={`Delete ${item.name} for everyone`}
                            disabled={Boolean(pendingMediaDeletionId)}
                            onClick={() => {
                              setMediaDeleteError('')
                              setMediaDeleteDialog(item)
                            }}
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {mediaCategory === 'videos' && activeMediaItems.length > 0 && (
                  <div className="media-gallery-video-grid">
                    {activeMediaItems.map((item) => (
                      <div className="media-gallery-video-card" key={item.id}>
                        <GalleryVideo item={item} />
                        {item.canDelete && (
                          <button
                            className="media-gallery-delete-button"
                            type="button"
                            aria-label={`Delete ${item.name} for everyone`}
                            disabled={Boolean(pendingMediaDeletionId)}
                            onClick={() => {
                              setMediaDeleteError('')
                              setMediaDeleteDialog(item)
                            }}
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {mediaCategory === 'documents' && activeMediaItems.length > 0 && (
                  <div className="media-gallery-document-list">
                    {activeMediaItems.map((item) => {
                      const extension = item.name.split('.').pop()?.toUpperCase() || 'FILE'
                      return (
                        <article className="media-gallery-document" key={item.id}>
                          <span className="attachment-file-icon" aria-hidden="true">{extension}</span>
                          <div className="media-gallery-document-details">
                            <strong>{item.name}</strong>
                            <small>
                              {extension} · {formatFileSize(item.sizeBytes)} · {formatMediaDate(item.uploadedAt)}
                            </small>
                            <small>Shared by {item.senderDisplayName}</small>
                          </div>
                          <MessageAttachment attachment={item} compact />
                          {item.canDelete && (
                            <button
                              className="media-gallery-delete-button media-gallery-document-delete"
                              type="button"
                              aria-label={`Delete ${item.name} for everyone`}
                              disabled={Boolean(pendingMediaDeletionId)}
                              onClick={() => {
                                setMediaDeleteError('')
                                setMediaDeleteDialog(item)
                              }}
                            >
                              Delete
                            </button>
                          )}
                        </article>
                      )
                    })}
                  </div>
                )}
                {mediaGallery.hasMore
                  && mediaGallery.key === mediaGalleryKey
                  && mediaGallery.requestKey === mediaGalleryRequestKey && (
                  <button
                    className="load-older-messages media-gallery-load-more"
                    type="button"
                    onClick={loadOlderMedia}
                    disabled={isLoadingMedia || isLoadingMoreMedia}
                  >
                    {isLoadingMoreMedia ? 'Loading older media…' : 'Load older media'}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
          <div
            className="chat-body"
            id="conversation-messages-panel"
            role="tabpanel"
            aria-labelledby="conversation-messages-tab"
            ref={threadRef}
          >
            <div className="chat-date"><span>Conversation</span></div>
            <div className="message-thread">
              {historyByConversation[activeId]?.hasMore && (
                <button
                  className="load-older-messages"
                  type="button"
                  onClick={loadOlderMessages}
                  disabled={isLoadingOlderMessages || isLoadingMessages}
                >
                  {isLoadingOlderMessages ? 'Loading older messages…' : 'Load older messages'}
                </button>
              )}
              {isLoadingMessages && activeMessages.length === 0 && (
                <div className="message-skeleton-list" role="status" aria-label="Loading messages">
                  <span className="skeleton-shape message-skeleton message-skeleton--left" />
                  <span className="skeleton-shape message-skeleton message-skeleton--right" />
                  <span className="skeleton-shape message-skeleton message-skeleton--left message-skeleton--short" />
                </div>
              )}
              {activeMessages.map((message) => {
                const isMine = message.senderId === user.id
                const isGroup = activeConversation.type === 'group'
                const isDeleted = message.messageType === 'deleted'
                const isEditing = editingMessage?.conversationId === activeId
                  && editingMessage.messageId === message.id
                const reactionPickerOpen = reactionPickerMessageId === message.id
                const messageActionsOpen = messageActionsMessageId === message.id
                const messageStatus = isGroup
                  ? message.readCount > 0
                    ? `Read ${message.readCount}/${message.recipientCount}`
                    : message.deliveredCount > 0
                      ? `Delivered ${message.deliveredCount}/${message.recipientCount}`
                      : 'Sent'
                  : message.readAt
                    ? 'Read'
                    : message.deliveredAt
                      ? 'Delivered'
                      : 'Sent'
                return (
                  <div
                    className={`message-line message-line--${isMine ? 'me' : 'them'}${isGroup ? ' message-line--group' : ''}${message.id === highlightedMessageId ? ' message-line--highlighted' : ''}`}
                    key={message.id}
                    data-message-id={message.id}
                  >
                    {(isGroup || !isMine) && (
                      <Avatar
                        name={message.senderDisplayName || message.senderUsername}
                        size="tiny"
                        profilePictureUrl={message.senderProfilePictureUrl}
                      />
                    )}
                    <div className="message-content">
                      {isGroup && (
                        <span className="message-sender-name">
                          {isMine ? 'You' : message.senderDisplayName || message.senderUsername}
                        </span>
                      )}
                      {isEditing ? (
                        <form className="message-edit-form" onSubmit={saveMessageEdit}>
                          <textarea
                            aria-label="Edit message"
                            value={editingMessage.content}
                            maxLength={4000}
                            autoFocus
                            onChange={(event) => setEditingMessage((current) => (
                              current?.messageId === message.id
                                ? { ...current, content: event.target.value }
                                : current
                            ))}
                          />
                          <div>
                            <button
                              className="message-action-button"
                              type="button"
                              onClick={() => setEditingMessage(null)}
                              disabled={pendingMessageActionId === message.id}
                            >
                              Cancel
                            </button>
                            <button
                              className="message-action-button message-action-button--primary"
                              type="submit"
                              disabled={
                                pendingMessageActionId === message.id
                                || !editingMessage.content.trim()
                              }
                            >
                              {pendingMessageActionId === message.id ? 'Saving…' : 'Save'}
                            </button>
                          </div>
                        </form>
                      ) : isDeleted ? (
                        <p className="message-bubble message-bubble--deleted">This message was deleted.</p>
                      ) : message.attachment ? (
                        <MessageAttachment attachment={message.attachment} />
                      ) : (
                        <p
                          className="message-bubble"
                          tabIndex={0}
                          role="group"
                          aria-label="Message. Press and hold to open actions, or use Enter or Space."
                          onPointerDown={(event) => startMessageHold(event, message.id)}
                          onPointerUp={clearMessageHold}
                          onPointerLeave={clearMessageHold}
                          onPointerCancel={clearMessageHold}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              setReactionPickerMessageId('')
                              setMessageActionsMessageId(message.id)
                            }
                          }}
                          onContextMenu={(event) => {
                            event.preventDefault()
                            clearMessageHold()
                            setMessageActionsMessageId(message.id)
                          }}
                        >
                          {message.content}
                        </p>
                      )}
                      {!isDeleted && message.reactions?.length > 0 && (
                        <div className="message-reactions" aria-label="Message reactions">
                          {message.reactions.map((reaction) => {
                            const hasReacted = reaction.users.some((reactor) => reactor.id === user.id)
                            const reactorNames = reaction.users
                              .map((reactor) => reactor.displayName || reactor.username)
                              .join(', ')
                            return (
                              <button
                                className={`message-reaction${hasReacted ? ' message-reaction--mine' : ''}`}
                                key={reaction.emoji}
                                type="button"
                                aria-label={`${hasReacted ? 'Remove your' : 'React with'} ${reaction.emoji} reaction, ${reaction.count} total${reactorNames ? `, by ${reactorNames}` : ''}`}
                                aria-pressed={hasReacted}
                                title={reactorNames}
                                disabled={pendingMessageActionId === message.id}
                                onClick={() => toggleMessageReaction(message, reaction.emoji)}
                              >
                                <span>{reaction.emoji}</span>
                                <span>{reaction.count}</span>
                              </button>
                            )
                          })}
                        </div>
                      )}
                      {!isDeleted && (
                        <>
                          {messageActionsOpen && (
                            <div className={`message-actions${isMine ? ' message-actions--mine' : ''}`}>
                              <button
                                className="message-action-button"
                                type="button"
                                aria-expanded={reactionPickerOpen}
                                onClick={() => setReactionPickerMessageId((current) => (
                                  current === message.id ? '' : message.id
                                ))}
                              >
                                React
                              </button>
                              {isMine && (
                                <>
                                  {message.messageType === 'text' && !isEditing && (
                                    <button
                                      className="message-action-button"
                                      type="button"
                                      onClick={() => beginMessageEdit(message)}
                                    >
                                      Edit
                                    </button>
                                  )}
                                  <button
                                    className="message-action-button"
                                    type="button"
                                    onClick={() => {
                                      setMessageActionsMessageId('')
                                      setDeleteDialog({
                                        conversationId: activeId,
                                        messageId: message.id,
                                        scope: 'me',
                                      })
                                    }}
                                  >
                                    Delete for me
                                  </button>
                                  <button
                                    className="message-action-button message-action-button--danger"
                                    type="button"
                                    onClick={() => {
                                      setMessageActionsMessageId('')
                                      setDeleteDialog({
                                        conversationId: activeId,
                                        messageId: message.id,
                                        scope: 'everyone',
                                      })
                                    }}
                                  >
                                    Delete for everyone
                                  </button>
                                </>
                              )}
                            </div>
                          )}
                        </>
                      )}
                      {reactionPickerOpen && !isDeleted && (
                        <div className="message-reaction-picker" role="group" aria-label="Choose a reaction">
                          {MESSAGE_REACTION_EMOJIS.map((emoji) => (
                            <button
                              key={emoji}
                              type="button"
                              aria-label={`React with ${emoji}`}
                              disabled={pendingMessageActionId === message.id}
                              onClick={() => toggleMessageReaction(message, emoji)}
                            >
                              {emoji}
                            </button>
                          ))}
                        </div>
                      )}
                      <span className="message-time">
                        {isGroup
                          ? `${isMine ? 'You' : message.senderDisplayName || message.senderUsername} · `
                          : isMine
                          ? 'You · '
                          : `${message.senderDisplayName || message.senderUsername} · @${message.senderUsername} · `}
                        {formatTime(message.createdAt)}
                        {message.editedAt && !isDeleted && <span className="message-edited-label"> · Edited</span>}
                        {isMine && (
                          <span
                            className={`message-status message-status--${(isGroup ? 'group' : messageStatus.toLowerCase())}`}
                            aria-label={`Message ${messageStatus.toLowerCase()}`}
                          >
                            {messageStatus}
                          </span>
                        )}
                      </span>
                    </div>
                  </div>
                )
              })}
              {!isLoadingMessages && activeMessages.length === 0 && (
                <p className="empty-thread">
                  {activeConversation.type === 'group'
                    ? 'This group is ready. Send the first message.'
                    : 'This conversation is ready. Send the first message.'}
                </p>
              )}
              {typingParticipant?.conversationId === activeId && (
                <p className="typing-indicator" role="status" aria-live="polite">
                  {activeConversation.type === 'group'
                    ? `${typingParticipant.displayName || typingParticipant.username} is typing...`
                    : `@${typingParticipant.username} is typing...`}
                </p>
              )}
            </div>
          </div>

          {selectedImageAttachment && (
            <div className="selected-image-preview" role="group" aria-label="Selected image">
              <img src={selectedImageAttachment.previewUrl} alt="Preview selected image" />
              <div className="selected-image-preview-details">
                <strong>{selectedImageAttachment.file.name}</strong>
                <small>{formatFileSize(selectedImageAttachment.file.size)}</small>
              </div>
              <div className="selected-image-preview-actions">
                <button
                  type="button"
                  className="profile-cancel-button"
                  disabled={isUploadingAttachment}
                  onClick={() => setSelectedImageAttachment(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="send-button"
                  disabled={isUploadingAttachment}
                  onClick={() => sendAttachment(selectedImageAttachment.file)}
                >
                  {isUploadingAttachment ? 'Uploading…' : 'Send image'}
                </button>
              </div>
            </div>
          )}
          {error && <p className="chat-error" role="alert">{error}</p>}
          {isUploadingAttachment && (
            <div className="attachment-upload-progress" role="status" aria-live="polite">
              <span>Uploading attachment… {attachmentUploadProgress}%</span>
              <progress max="100" value={attachmentUploadProgress} />
            </div>
          )}
          <form className="message-composer" onSubmit={sendMessage}>
            <input
              ref={attachmentInputRef}
              className="attachment-input"
              type="file"
              accept=".jpg,.jpeg,.png,.webp,.mp4,.webm,.pdf,.docx,.xlsx,.pptx,image/jpeg,image/png,image/webp,video/mp4,video/webm,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.openxmlformats-officedocument.presentationml.presentation"
              aria-label="Choose an image, video, or document"
              onChange={handleAttachmentSelection}
              disabled={isUploadingAttachment || Boolean(selectedImageAttachment)}
            />
            <button
              className="attachment-button"
              type="button"
              aria-label="Attach an image, video, or document"
              title="Attach an image, video, or document"
              onClick={() => attachmentInputRef.current?.click()}
              disabled={isUploadingAttachment || Boolean(selectedImageAttachment)}
            >
              <Icon name="paperclip" size={18} />
            </button>
            <input
              aria-label="Message"
              placeholder="Message..."
              value={draft}
              maxLength={4000}
              onChange={handleDraftChange}
            />
            <button
              className="send-button"
              type="submit"
              disabled={!draft.trim() || isSending || isUploadingAttachment || Boolean(selectedImageAttachment)}
            >
              {isSending ? 'Sending…' : 'Send'}
            </button>
          </form>
              </>
            )}
        </section>
      ) : (
        <section className="chat-panel chat-empty">
          <Icon name="send" size={42} />
          <h2>{isLoadingChats ? 'Loading your conversations' : 'Start a conversation'}</h2>
          <p>
            {isLoadingChats
              ? 'Loading records from your database.'
              : 'Choose another registered user to start a private chat.'}
          </p>
          {!isLoadingChats && (
            <button className="send-button empty-start-button" type="button" onClick={openContactPicker}>
              Find a user
            </button>
          )}
          {error && <p className="chat-error" role="alert">{error}</p>}
        </section>
      )}

      {mediaViewer && (
        <div
          className="modal-backdrop media-viewer-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setMediaViewer(null)
          }}
        >
          <section
            className="media-viewer-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="media-viewer-title"
          >
            <header className="media-viewer-header">
              <div>
                <h2 id="media-viewer-title">{mediaViewer.name}</h2>
                <p>{formatMediaDate(mediaViewer.uploadedAt)}</p>
              </div>
              <button
                className="icon-button"
                type="button"
                aria-label="Close photo viewer"
                onClick={() => setMediaViewer(null)}
              >
                <Icon name="close" />
              </button>
            </header>
            <div className="media-viewer-image">
              {mediaViewerError
                ? <p role="alert">{mediaViewerError}</p>
                : (
                  <img
                    src={apiUrl(mediaViewer.url)}
                    alt={mediaViewer.name}
                    crossOrigin="use-credentials"
                    onError={() => setMediaViewerError('This photo is temporarily unavailable.')}
                  />
                )}
            </div>
          </section>
        </div>
      )}

      {mediaDeleteDialog && (
        <div
          className="modal-backdrop"
          onMouseDown={(event) => {
            if (
              event.target === event.currentTarget
              && pendingMediaDeletionId !== mediaDeleteDialog.id
            ) {
              setMediaDeleteDialog(null)
            }
          }}
        >
          <section
            className="message-delete-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="media-delete-title"
          >
            <h2 id="media-delete-title">Delete shared media?</h2>
            <p>
              This removes the media and its message for everyone. Deletion is only available
              to the sender within 15 minutes.
            </p>
            {mediaDeleteError && <p role="alert">{mediaDeleteError}</p>}
            <div className="message-delete-actions">
              <button
                className="profile-cancel-button"
                type="button"
                onClick={() => setMediaDeleteDialog(null)}
                disabled={pendingMediaDeletionId === mediaDeleteDialog.id}
              >
                Cancel
              </button>
              <button
                className="message-action-button message-action-button--danger"
                type="button"
                onClick={deleteGalleryAttachment}
                disabled={pendingMediaDeletionId === mediaDeleteDialog.id}
              >
                {pendingMediaDeletionId === mediaDeleteDialog.id ? 'Deleting…' : 'Delete media'}
              </button>
            </div>
          </section>
        </div>
      )}

      {deleteDialog && (
        <div
          className="modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !pendingMessageActionId) {
              setDeleteDialog(null)
            }
          }}
        >
          <section
            className="message-delete-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="message-delete-title"
          >
            <h2 id="message-delete-title">
              {deleteDialog.scope === 'everyone' ? 'Delete for everyone?' : 'Delete for me?'}
            </h2>
            <p>
              {deleteDialog.scope === 'everyone'
                ? 'This removes the message and its attachment for every participant.'
                : 'This hides the message from your conversation history only.'}
            </p>
            <div className="message-delete-actions">
              <button
                className="profile-cancel-button"
                type="button"
                onClick={() => setDeleteDialog(null)}
                disabled={pendingMessageActionId === deleteDialog.messageId}
              >
                Cancel
              </button>
              <button
                className="message-action-button message-action-button--danger"
                type="button"
                onClick={confirmMessageDeletion}
                disabled={pendingMessageActionId === deleteDialog.messageId}
              >
                {pendingMessageActionId === deleteDialog.messageId ? 'Deleting…' : 'Delete message'}
              </button>
            </div>
          </section>
        </div>
      )}

      {isContactPickerOpen && (
        <div className="modal-backdrop" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setIsContactPickerOpen(false)
        }}>
          <section className="contact-picker" role="dialog" aria-modal="true" aria-labelledby="contact-picker-title">
            <header>
              <div>
                <h2 id="contact-picker-title">Start a conversation</h2>
                <p>Choose an account registered in this app.</p>
              </div>
              <button
                className="icon-button"
                type="button"
                aria-label="Close"
                onClick={() => setIsContactPickerOpen(false)}
              >
                <Icon name="close" />
              </button>
            </header>
            <div className="contact-picker-list">
              {contactError && <p className="chat-error" role="alert">{contactError}</p>}
              {contacts.map((contact) => (
                <button
                  className="contact-picker-row"
                  key={contact.id}
                  type="button"
                  onClick={() => openConversation(contact.id)}
                >
                  <Avatar
                    name={contact.displayName || contact.username}
                    online={contact.online}
                    profilePictureUrl={contact.profilePictureUrl}
                  />
                  <span>{contact.displayName || contact.username} · @{contact.username}</span>
                  <small>{contact.online ? 'Online' : 'Offline'}</small>
                  <span className="contact-picker-action">
                    {contact.conversationId ? 'Open' : 'Message'}
                  </span>
                </button>
              ))}
              {contacts.length === 0 && (
                <p className="empty-search">
                  No other accounts are registered yet. Create another account in a separate browser session.
                </p>
              )}
            </div>
          </section>
        </div>
      )}

      {isGroupCreationOpen && (
        <div className="modal-backdrop" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setIsGroupCreationOpen(false)
        }}>
          <section
            className="group-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="group-create-title"
          >
            <header>
              <div>
                <h2 id="group-create-title">Create a group</h2>
                <p>Choose a name and at least two members.</p>
              </div>
              <button
                className="icon-button"
                type="button"
                aria-label="Close group creation"
                onClick={() => setIsGroupCreationOpen(false)}
              >
                <Icon name="close" />
              </button>
            </header>
            <form className="group-dialog-body" onSubmit={createGroup}>
              <label className="group-field">
                <span>Group name</span>
                <input
                  type="text"
                  value={groupNameDraft}
                  maxLength={80}
                  required
                  onChange={(event) => setGroupNameDraft(event.target.value)}
                />
              </label>
              <label className="group-field">
                <span>Group picture <small>Optional · JPEG, PNG, or WebP · up to 5 MB</small></span>
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  onChange={(event) => setGroupPictureFile(event.target.files?.[0] || null)}
                />
              </label>
              <div className="group-select-list" aria-label="Select group members">
                {contacts.map((contact) => (
                  <label className="group-select-row" key={contact.id}>
                    <input
                      type="checkbox"
                      checked={selectedGroupMemberIds.includes(contact.id)}
                      onChange={(event) => setSelectedGroupMemberIds((current) => (
                        event.target.checked
                          ? [...current, contact.id]
                          : current.filter((id) => id !== contact.id)
                      ))}
                    />
                    <Avatar
                      name={contact.displayName || contact.username}
                      size="tiny"
                      profilePictureUrl={contact.profilePictureUrl}
                    />
                    <span>{contact.displayName || contact.username} · @{contact.username}</span>
                  </label>
                ))}
                {contacts.length === 0 && (
                  <p className="empty-search">Create another account before starting a group.</p>
                )}
              </div>
              <p className="group-selection-count">
                {selectedGroupMemberIds.length} selected · you will be the group admin
              </p>
              {groupCreationError && <p className="profile-error" role="alert">{groupCreationError}</p>}
              <div className="group-form-actions">
                <button
                  className="profile-cancel-button"
                  type="button"
                  onClick={() => setIsGroupCreationOpen(false)}
                >
                  Cancel
                </button>
                <button className="send-button" type="submit" disabled={isCreatingGroup}>
                  {isCreatingGroup ? 'Creating…' : 'Create group'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      {groupDialog && (
        <div
          className="modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setGroupDialog(null)
              setGroupInfo(null)
              setGroupManageError('')
            }
          }}
        >
          <section
            className="group-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="group-info-title"
          >
            <header>
              <div>
                <h2 id="group-info-title">{groupInfo?.group.name || 'Group information'}</h2>
                <p>{groupInfo ? `${groupInfo.group.memberCount} members` : 'Loading group details…'}</p>
              </div>
              <button
                className="icon-button"
                type="button"
                aria-label="Close group information"
                onClick={() => {
                  setGroupDialog(null)
                  setGroupInfo(null)
                  setGroupManageError('')
                }}
              >
                <Icon name="close" />
              </button>
            </header>
            {groupInfo?.group.id === groupDialog.id ? (
              <div className="group-dialog-body">
                <div className="group-overview">
                  <Avatar
                    name={groupInfo.group.name}
                    size="large"
                    profilePictureUrl={groupInfo.group.pictureUrl}
                  />
                  <div>
                    <strong>{groupInfo.group.name}</strong>
                    <span>{groupInfo.group.role === 'admin' ? 'You are an admin' : 'Group member'}</span>
                  </div>
                </div>

                {groupInfo.group.role === 'admin' && (
                  <>
                    <form className="group-inline-form" onSubmit={saveGroupName}>
                      <label className="group-field">
                        <span>Group name</span>
                        <input
                          type="text"
                          value={groupNameEdit}
                          maxLength={80}
                          required
                          onChange={(event) => setGroupNameEdit(event.target.value)}
                        />
                      </label>
                      <button className="send-button" type="submit" disabled={isUpdatingGroup}>
                        Save name
                      </button>
                    </form>
                    <label className="group-field">
                      <span>Group picture <small>JPEG, PNG, or WebP · up to 5 MB</small></span>
                      <input
                        type="file"
                        accept="image/jpeg,image/png,image/webp"
                        disabled={isUpdatingGroup}
                        onChange={updateGroupPicture}
                      />
                    </label>
                    {groupInfo.group.pictureUrl && (
                      <button
                        className="profile-remove-picture"
                        type="button"
                        disabled={isUpdatingGroup}
                        onClick={removeGroupPicture}
                      >
                        Remove group picture
                      </button>
                    )}
                    {availableGroupContacts.length > 0 && (
                      <form className="group-add-members" onSubmit={addGroupMembers}>
                        <label className="group-field">
                          <span>Add members <small>Hold Ctrl or Command to select several</small></span>
                          <select
                            multiple
                            value={selectedAddMemberIds}
                            onChange={(event) => setSelectedAddMemberIds(
                              [...event.target.selectedOptions].map((option) => option.value),
                            )}
                          >
                            {availableGroupContacts.map((contact) => (
                              <option key={contact.id} value={contact.id}>
                                {contact.displayName || contact.username} · @{contact.username}
                              </option>
                            ))}
                          </select>
                        </label>
                        <button
                          className="send-button"
                          type="submit"
                          disabled={isUpdatingGroup || selectedAddMemberIds.length === 0}
                        >
                          Add selected members
                        </button>
                      </form>
                    )}
                  </>
                )}

                <div className="group-members-heading">
                  <strong>Members</strong>
                  <span>{groupInfo.group.memberCount}</span>
                </div>
                <div className="group-member-list">
                  {groupInfo.members.map((member) => (
                    <div className="group-member-row" key={member.id}>
                      <Avatar
                        name={member.displayName || member.username}
                        size="tiny"
                        profilePictureUrl={member.profilePictureUrl}
                      />
                      <span>
                        <strong>{member.displayName || member.username}</strong>
                        <small>@{member.username} · {member.role}</small>
                      </span>
                      {groupInfo.group.role === 'admin' && member.id !== user.id && (
                        <button
                          className="group-remove-member"
                          type="button"
                          disabled={isUpdatingGroup}
                          onClick={() => removeGroupMember(member.id)}
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  ))}
                </div>
                {groupInfo.nextCursor && (
                  <button
                    className="profile-cancel-button group-load-more"
                    type="button"
                    onClick={loadMoreGroupMembers}
                  >
                    Load more members
                  </button>
                )}
                {groupManageError && <p className="profile-error" role="alert">{groupManageError}</p>}
                <button
                  className="group-leave-button"
                  type="button"
                  disabled={isUpdatingGroup}
                  onClick={leaveGroup}
                >
                  Leave group
                </button>
              </div>
            ) : (
              <div className="group-loading">
                {groupManageError ? (
                  <>
                    <p className="profile-error" role="alert">{groupManageError}</p>
                    <button
                      className="profile-cancel-button"
                      type="button"
                      onClick={() => loadGroupInfo(groupDialog.id).catch((requestError) => {
                        setGroupManageError(requestError.message)
                      })}
                    >
                      Retry
                    </button>
                  </>
                ) : (
                  <p>Loading group details…</p>
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {profileDialog && (
        <div
          className="modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !isUpdatingPicture) {
              setProfileDialog(null)
              setIsEditingProfile(false)
              setProfilePictureSelection(null)
            }
          }}
        >
          <section
            className="profile-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="profile-dialog-title"
          >
            <header>
              <div>
                <h2 id="profile-dialog-title">
                  {isEditingProfile ? 'Edit your profile' : 'Profile'}
                </h2>
                <p>@{profileDialog.username}</p>
              </div>
              <button
                className="icon-button"
                type="button"
                aria-label="Close profile"
                disabled={isUpdatingPicture}
                onClick={() => {
                  setProfileDialog(null)
                  setIsEditingProfile(false)
                  setProfilePictureSelection(null)
                }}
              >
                <Icon name="close" />
              </button>
            </header>
            <div className="profile-dialog-body">
              <div className="profile-overview">
                <Avatar
                  name={profileDialog.displayName || profileDialog.username}
                  size="large"
                  profilePictureUrl={profileDialog.profilePictureUrl}
                />
                <div>
                  <strong>{profileDialog.displayName || profileDialog.username}</strong>
                  <span>@{profileDialog.username}</span>
                </div>
              </div>

              {isEditingProfile ? (
                <form className="profile-form" onSubmit={saveProfile}>
                  <label>
                    <span>Display name</span>
                    <input
                      type="text"
                      value={profileDraft.displayName}
                      maxLength={80}
                      required
                      onChange={(event) => setProfileDraft((current) => ({
                        ...current,
                        displayName: event.target.value,
                      }))}
                    />
                  </label>
                  <label>
                    <span>About you</span>
                    <textarea
                      value={profileDraft.bio}
                      maxLength={280}
                      rows={4}
                      onChange={(event) => setProfileDraft((current) => ({
                        ...current,
                        bio: event.target.value,
                      }))}
                    />
                    <small>{profileDraft.bio.length}/280</small>
                  </label>
                  <label className="profile-picture-upload">
                    <span>Profile picture</span>
                    <small>JPEG, PNG, or WebP · up to 5 MB</small>
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      disabled={isUpdatingPicture || isSavingProfile}
                      onChange={selectProfilePicture}
                    />
                  </label>
                  {profilePictureSelection && (
                    <div className="profile-picture-preview" role="group" aria-label="Selected profile picture">
                      <img
                        src={profilePictureSelection.previewUrl}
                        alt="Preview selected profile picture"
                      />
                      <div className="profile-picture-preview-details">
                        <strong>{profilePictureSelection.file.name}</strong>
                        <small>{formatFileSize(profilePictureSelection.file.size)}</small>
                      </div>
                      {isUpdatingPicture && (
                        <div className="profile-picture-upload-progress" role="status" aria-live="polite">
                          <span>Uploading picture… {profilePictureUploadProgress}%</span>
                          <progress max="100" value={profilePictureUploadProgress} />
                        </div>
                      )}
                      <div className="profile-picture-preview-actions">
                        <button
                          className="profile-cancel-button"
                          type="button"
                          disabled={isUpdatingPicture}
                          onClick={() => setProfilePictureSelection(null)}
                        >
                          Cancel
                        </button>
                        <button
                          className="send-button"
                          type="button"
                          disabled={isUpdatingPicture}
                          onClick={uploadSelectedProfilePicture}
                        >
                          {isUpdatingPicture ? 'Uploading…' : 'Upload picture'}
                        </button>
                      </div>
                    </div>
                  )}
                  {profileDialog.profilePictureUrl && (
                    <button
                      className="profile-remove-picture"
                      type="button"
                      disabled={isUpdatingPicture || isSavingProfile || Boolean(profilePictureSelection)}
                      onClick={removeProfilePicture}
                    >
                      {isUpdatingPicture ? 'Updating picture…' : 'Remove profile picture'}
                    </button>
                  )}
                  {profileError && <p className="profile-error" role="alert">{profileError}</p>}
                  <div className="profile-form-actions">
                    <button
                      className="profile-cancel-button"
                      type="button"
                      disabled={isUpdatingPicture}
                      onClick={() => {
                        setIsEditingProfile(false)
                        setProfilePictureSelection(null)
                        setProfileError('')
                      }}
                    >
                      Cancel
                    </button>
                    <button
                      className="send-button"
                      type="submit"
                      disabled={isSavingProfile || isUpdatingPicture || Boolean(profilePictureSelection)}
                    >
                      {isSavingProfile ? 'Saving…' : 'Save changes'}
                    </button>
                  </div>
                </form>
              ) : (
                <div className="profile-view">
                  <p>{profileDialog.bio || 'No bio yet.'}</p>
                  {profileDialog.id === user.id && (
                    <button className="send-button" type="button" onClick={editOwnProfile}>
                      Edit profile
                    </button>
                  )}
                  {profileError && <p className="profile-error" role="alert">{profileError}</p>}
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {notificationSettingsOpen && (
        <div
          className="modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setNotificationSettingsOpen(false)
          }}
        >
          <section
            className="notification-settings-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="notification-settings-title"
          >
            <header className="notification-settings-heading">
              <div>
                <h2 id="notification-settings-title">Notification settings</h2>
                <p>Notifications are delivered while you are signed in.</p>
              </div>
              <button
                className="icon-button"
                type="button"
                aria-label="Close notification settings"
                onClick={() => setNotificationSettingsOpen(false)}
              >
                <Icon name="close" />
              </button>
            </header>
            <div className="notification-settings-body">
              <label className="notification-setting">
                <span>
                  <strong>Notifications</strong>
                  <small>Show alerts for conversations you are not viewing.</small>
                </span>
                <input
                  type="checkbox"
                  checked={notificationPreferences.enabled}
                  disabled={isSavingNotificationSettings || !notificationSettingsLoaded}
                  onChange={(event) => updateNotificationPreferences({ enabled: event.target.checked })}
                />
              </label>
              <label className="notification-setting">
                <span>
                  <strong>Message previews</strong>
                  <small>Include message text in alerts and notification previews.</small>
                </span>
                <input
                  type="checkbox"
                  checked={notificationPreferences.showPreview}
                  disabled={
                    isSavingNotificationSettings
                    || !notificationSettingsLoaded
                    || !notificationPreferences.enabled
                  }
                  onChange={(event) => updateNotificationPreferences({ showPreview: event.target.checked })}
                />
              </label>
              <div className="browser-notification-setting">
                <div>
                  <strong>Browser notifications</strong>
                  <small>
                    {notificationPermission === 'granted'
                      ? 'Allowed by this browser'
                      : notificationPermission === 'denied'
                        ? 'Blocked in browser settings'
                        : notificationPermission === 'unsupported'
                          ? 'Not supported by this browser'
                          : 'Permission has not been requested'}
                  </small>
                </div>
                <button
                  type="button"
                  disabled={notificationPermission !== 'default'}
                  onClick={requestNotificationPermission}
                >
                  {notificationPermission === 'default' ? 'Allow' : 'Browser settings'}
                </button>
              </div>
              {!notificationSettingsLoaded && (
                <div className="notification-settings-note" role="status">
                  <span>{notificationSettingsError || 'Loading your saved preferences…'}</span>
                  {notificationSettingsError && (
                    <button type="button" onClick={retryNotificationSummary}>Retry</button>
                  )}
                </div>
              )}
              {notificationSettingsError && (
                <p className="notification-settings-error" role="alert">{notificationSettingsError}</p>
              )}
            </div>
          </section>
        </div>
      )}

      {notificationToast && (
        <aside className="notification-toast" role="status" aria-live="polite">
          <button
            className="notification-toast-content"
            type="button"
            onClick={() => openNotifiedConversation(notificationToast.conversationId)}
          >
            <strong>{notificationToast.title}</strong>
            <span>{notificationToast.body}</span>
          </button>
          <button
            className="notification-toast-dismiss"
            type="button"
            aria-label="Dismiss notification"
            onClick={dismissNotificationToast}
          >
            <Icon name="close" size={16} />
          </button>
        </aside>
      )}
    </main>
  )
}

export default App
