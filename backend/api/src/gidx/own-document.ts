/**
 * Where in our private bucket a document is that this person uploaded, from the
 * address that uploadPrivateImage returned. Nothing for any other address: we
 * read what it points to, and delete it afterwards.
 */
export const getOwnDocumentPath = (
  fileUrl: string,
  bucket: string,
  userId: string
) => {
  try {
    const url = new URL(fileUrl)
    const prefix = `/v0/b/${bucket}/o/`
    const object = url.pathname.slice(prefix.length)
    const path = decodeURIComponent(object)
    if (
      url.origin === 'https://firebasestorage.googleapis.com' &&
      url.pathname.startsWith(prefix) &&
      !object.includes('/') &&
      path.startsWith(`private-images/${userId}/`)
    )
      return path
  } catch {
    // Not an address at all.
  }
  return undefined
}
