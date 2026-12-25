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
  return await uploadImage(file, storageRef, onProgress, GIVE_UP_AFTER_MS)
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
