import { api } from './api'

// Makes a new personal API key on the server, replacing the old one. This is
// the only time the key is returned: the server keeps just a hash of it.
export const generateNewApiKey = async () => {
  try {
    const { apiKey } = await api('me/api-key/create', {})
    return apiKey
  } catch (e) {
    console.error(e)
    return undefined
  }
}
