import { APIError, APIHandler } from 'api/helpers/endpoint'
import { OFFER_OPTIONAL_ID_VERIFICATION } from 'common/user'

// Phone verification is deprecated - identity verification via iDenfy is now used instead
export const verifyPhoneNumber: APIHandler<'verify-phone-number'> = async () => {
  throw new APIError(
    403,
    OFFER_OPTIONAL_ID_VERIFICATION
      ? 'Phone verification is no longer available. Please use identity verification instead.'
      : 'Phone verification is no longer available.'
  )
}
