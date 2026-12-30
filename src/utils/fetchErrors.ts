import type { Response } from 'node-fetch'

/**
 * `node-fetch` puts the full request URL in the message of every error it
 * throws, whether the request failed or the body could not be read. Replaces
 * such an error with one that is safe to log when the URL holds a secret.
 * Returns any other error as it is.
 */
export const hideFetchUrl = (error: unknown): unknown => {
  if (!(error instanceof Error) || error.name !== 'FetchError') return error
  const { type, code } = error as Error & { type?: string; code?: string }
  return new Error(
    `request failed: ${[type, code].filter(text => text != null).join(' ')}`
  )
}

/**
 * Describes a refused request, with the start of the body since that is where
 * APIs explain themselves. An error page can quote the request back, so pass
 * any `secret` the request held to keep it out.
 */
export const makeResponseError = async (
  name: string,
  response: Response,
  secret: string = ''
): Promise<Error> => {
  const text = await response.text()
  const safeText = secret === '' ? text : text.split(secret).join('<hidden>')
  return new Error(
    `${name} returned with status: ${response.status} ${safeText.slice(0, 300)}`
  )
}
