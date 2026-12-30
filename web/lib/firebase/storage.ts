import {
  ref,
  uploadBytesResumable,
  getDownloadURL,
  StorageReference,
} from 'firebase/storage'
import { nanoid } from 'common/util/random'
import { privateStorage, storage } from './init'
import Compressor from 'compressorjs'
import { last } from 'lodash'

const ONE_YEAR_SECS = 60 * 60 * 24 * 365
// Sending a comment waits for its picture. Firebase itself goes on for ten
// minutes, or for ever if the server takes the picture and doesn't answer.
const GIVE_UP_AFTER_MS = 60_000

export const uploadPublicImage = async (
  username: string,
  file: File,
  prefix?: string,
  onProgress?: (progress: number, isRunning: boolean) => void
) => {
  // Replace filename with a nanoid to avoid collisions
  const ext = last(file.name.split('.'))
  const filename = `${nanoid(10)}.${ext}`
  const storageRef = ref(
    storage,
    `user-images/${username}${prefix ? '/' + prefix : ''}/${filename}`
  )
  return await uploadImage(
    await removePhotoDetails(file),
    storageRef,
    onProgress,
    GIVE_UP_AFTER_MS
  )
}

/**
 * Photos can hold the place they were taken, and anyone can download a public
 * image. Drawing the photo again leaves that out. Photos over 1 MB are drawn
 * again in uploadImage.
 */
export const removePhotoDetails = async (file: File) => {
  if (file.size > 1024 ** 2 || !(await hasPhotoDetails(file))) return file
  return await new Promise<File>((resolve, reject) => {
    new Compressor(file, {
      quality: 0.9,
      mimeType: 'image/jpeg', // whatever the file is named
      maxWidth: 4096, // iPhones can't draw many more pixels
      maxHeight: 4096,
      // Otherwise it returns the original when the new file is larger.
      strict: false,
      // It also returns the original when the browser can't draw the photo.
      success: (drawn: File) =>
        drawn === file ? reject('Failed to read the image.') : resolve(drawn),
      error: (error) => reject(error.message),
    })
  })
}

// Cameras write the details as an APP1 block (Exif or XMP) before the picture.
const hasPhotoDetails = async (file: File) => {
  if (/hei[cf]/.test(file.type)) return true // iPhone photos
  const bytes = new DataView(await file.arrayBuffer())
  if (bytes.byteLength < 4 || bytes.getUint16(0) !== 0xffd8) return false
  let at = 2
  while (at + 4 <= bytes.byteLength) {
    const marker = bytes.getUint16(at)
    if (marker === 0xffda) return false // The picture starts here.
    // Not a normal block: draw the photo again to be safe.
    if (marker === 0xffe1 || marker < 0xff01 || marker === 0xffff) return true
    at += 2 + bytes.getUint16(at + 2)
  }
  return true
}

const uploadImage = async (
  file: File,
  storageRef: StorageReference,
  onProgress?: (progress: number, isRunning: boolean) => void,
  // How long to go on without any progress.
  giveUpAfterMs?: number
) => {
  if (file.size > 20 * 1024 ** 2) {
    return Promise.reject('File is over 20 MB')
  }

  if (file.type === 'application/pdf' && file.size > 2 * 1024 ** 2) {
    return Promise.reject('PDF file is over 2MB, please submit a smaller file.')
  }

  // if  >1MB compress
  if (file.type.startsWith('image/') && file.size > 1024 ** 2) {
    file = await new Promise((resolve, reject) => {
      new Compressor(file, {
        quality: 0.6,
        maxHeight: 1920,
        maxWidth: 1920,
        convertSize: 1000000, // if result >1MB turn to jpeg
        convertTypes: ['image/png', 'image/avif', 'image/heic', 'image/heif'],
        // Not the original, which can hold a location. A GIF can't, and
        // drawing it again stops it moving.
        strict: file.type === 'image/gif',
        success: (file: File) => resolve(file),
        error: (error) => reject(error.message),
      })
    })
  }

  const uploadTask = uploadBytesResumable(storageRef, file, {
    cacheControl: `public, max-age=${ONE_YEAR_SECS}`,
  })

  let resolvePromise: (url: string) => void
  let rejectPromise: (reason?: any) => void

  const promise = new Promise<string>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })

  let bytesSent = 0
  let giveUpTimer: ReturnType<typeof setTimeout> | undefined
  const restartGiveUpTimer = () => {
    if (!giveUpAfterMs) return
    clearTimeout(giveUpTimer)
    giveUpTimer = setTimeout(() => {
      rejectPromise('Your picture is not getting through. Please try again.')
      uploadTask.cancel()
    }, giveUpAfterMs)
  }
  restartGiveUpTimer()

  const unsubscribe = uploadTask.on(
    'state_changed',
    (snapshot) => {
      if (snapshot.bytesTransferred > bytesSent) {
        bytesSent = snapshot.bytesTransferred
        restartGiveUpTimer()
      }
      const progress = snapshot.bytesTransferred / snapshot.totalBytes
      const isRunning = snapshot.state === 'running'
      if (onProgress) onProgress(progress, isRunning)
    },
    (error) => {
      // A full list of error codes is available at
      // https://firebase.google.com/docs/storage/web/handle-errors
      rejectPromise(error)
      unsubscribe()
    },
    () => {
      getDownloadURL(uploadTask.snapshot.ref).then(
        resolvePromise,
        rejectPromise
      )

      unsubscribe()
    }
  )

  try {
    return await promise
  } finally {
    clearTimeout(giveUpTimer)
  }
}

export const uploadPrivateImage = async (
  userId: string,
  file: File,
  fileName: string,
  onProgress?: (progress: number, isRunning: boolean) => void
) => {
  const path = `private-images/${userId}/${fileName}`
  const storageRef = ref(privateStorage, path)
  return await uploadImage(file, storageRef, onProgress)
}
