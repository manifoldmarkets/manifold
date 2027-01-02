import { getIdentityVerificationDocuments } from 'api/gidx/get-verification-documents'
import { APIError, APIHandler } from 'api/helpers/endpoint'
import { DEV_CONFIG } from 'common/envs/dev'
import { PROD_CONFIG } from 'common/envs/prod'
import { DocumentRegistrationResponse } from 'common/gidx/gidx'
import * as admin from 'firebase-admin'
import { track } from 'shared/analytics'
import { getGIDXStandardParams, GIDX_BASE_URL } from 'shared/gidx/helpers'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import { updateUser } from 'shared/supabase/users'
import { isProd, log } from 'shared/utils'
import { getOwnDocumentPath } from './own-document'

const ENDPOINT =
  GIDX_BASE_URL + '/v3.0/api/DocumentLibrary/DocumentRegistration'
export const uploadDocument: APIHandler<'upload-document-gidx'> = async (
  props,
  auth
) => {
  const { fileUrl, CategoryType, fileName } = props

  const bucket = isProd()
    ? PROD_CONFIG.firebaseConfig.privateBucket
    : DEV_CONFIG.firebaseConfig.privateBucket
  const filePath = getOwnDocumentPath(fileUrl, bucket, auth.uid)
  if (!filePath) throw new APIError(400, 'Please upload the document again')

  const form = new FormData()
  const fileBlob = await getBlobFromUrl(fileUrl)
  form.append('file', fileBlob, fileName)

  const body = {
    ...getGIDXStandardParams(),
    MerchantCustomerID: auth.uid,
    CategoryType,
    DocumentStatus: 1,
  }
  form.append('json', JSON.stringify(body))
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    body: form,
  })
  if (!res.ok) {
    throw new APIError(400, 'GIDX registration failed')
  }
  const data = (await res.json()) as DocumentRegistrationResponse
  if (data.ResponseCode !== 0) {
    throw new APIError(400, data.ResponseMessage)
  }
  const { Document } = data
  log(
    'Uploaded document to GIDX successfully',
    'userId',
    auth.uid,
    'DocumentID',
    Document.DocumentID,
    'FileName',
    Document.FileName
  )
  await deleteFileFromFirebase(bucket, filePath)
  const { isPending } = await getIdentityVerificationDocuments(auth.uid)

  const pg = createSupabaseDirectClient()
  if (isPending) {
    // They passed the reason codes and have the required documents
    await updateUser(pg, auth.uid, {
      kycDocumentStatus: 'pending',
    })
  }
  track(auth.uid, 'gidx document uploaded', {
    needsMoreDocuments: !isPending,
    fileName,
  })
  return { status: 'success' }
}

const getBlobFromUrl = async (fileUrl: string): Promise<Blob> => {
  const response = await fetch(fileUrl)
  if (!response.ok) {
    throw new APIError(400, `Error retrieving file: ${response.status}`)
  }
  return await response.blob()
}

const deleteFileFromFirebase = async (bucket: string, filePath: string) => {
  const file = admin.storage().bucket(bucket).file(filePath)

  try {
    await file.delete()
    log(`Successfully deleted file: ${filePath}`)
  } catch (error) {
    log.error('Error deleting the file:', { error })
  }
}
