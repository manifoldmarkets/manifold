import { APIError, APIHandler } from './helpers/endpoint'
import { createSupabaseDirectClient } from 'shared/supabase/init'
import {
  updatePrivateUser as updatePrivateUserData,
  UpdateType,
} from 'shared/supabase/users'
import { FieldVal } from 'shared/supabase/utils'
import { DELETE_PUSH_TOKEN } from 'common/notification'

export const updatePrivateUser: APIHandler<'me/private/update'> = async (
  props,
  auth
) => {
  // Where payouts and account emails go can only be changed from a signed-in
  // session: a stolen API key must not be able to redirect them. (API keys
  // themselves are made by 'me/api-key/create'.)
  if (
    (props.paymentInfo !== undefined || props.email !== undefined) &&
    auth.creds.kind !== 'jwt'
  ) {
    throw new APIError(
      403,
      'Sign in on the website to change your email or payment details.'
    )
  }

  const pg = createSupabaseDirectClient()

  const updates = {
    ...props,
  } as UpdateType
  if (props.pushToken === DELETE_PUSH_TOKEN) {
    updates.pushToken = FieldVal.delete()
  }

  await updatePrivateUserData(pg, auth.uid, updates)
}
