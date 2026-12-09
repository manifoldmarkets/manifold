import { api } from './api'

// Makes a new personal API key on the server. This is the only time the key
// is returned: the server keeps just a hash of it. Without replace, it fails
// if the user already has a key; with it, the old key stops working.
export const generateNewApiKey = async (replace: boolean) => {
  const { apiKey } = await api('me/api-key/create', { replace })
  return apiKey
}
