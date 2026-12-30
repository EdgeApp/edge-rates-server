import { assert } from 'chai'
import { createServer, type Server } from 'http'
import { after, before, describe, it } from 'mocha'
import type { AddressInfo } from 'net'
import fetch from 'node-fetch'

import { hideFetchUrl, makeResponseError } from '../src/utils/fetchErrors'

describe('fetchErrors', () => {
  let server: Server
  let uri: string

  // `/hang` never answers, `/stall` never finishes its body, and anything else
  // gets a 403 that quotes the request:
  before(done => {
    server = createServer((req, res) => {
      if (req.url?.startsWith('/hang') === true) return
      if (req.url?.startsWith('/stall') === true) {
        res.write('{')
        return
      }
      res.statusCode = 403
      res.end(`quota spent for ${req.url ?? ''}`)
    })
    server.listen(0, '127.0.0.1', () => {
      uri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      done()
    })
  })
  after(() => {
    server.close()
  })

  const failure = async (promise: Promise<unknown>): Promise<string> =>
    await promise.then(
      () => 'no error',
      (error: unknown) => {
        // Confirm the raw error does leak, so this test cannot pass by chance:
        assert.include(String(error), 'SECRET')
        return String(hideFetchUrl(error))
      }
    )

  it('should hide the URL when a request times out', async () => {
    assert.equal(
      await failure(fetch(`${uri}/hang?key=SECRET`, { timeout: 20 })),
      'Error: request failed: request-timeout'
    )
  })

  it('should hide the URL when a connection is refused', async () => {
    assert.equal(
      await failure(fetch('http://127.0.0.1:1/?key=SECRET')),
      'Error: request failed: system ECONNREFUSED'
    )
  })

  it('should hide the URL when a body cannot be read', async () => {
    const bad = await fetch(`${uri}/?key=SECRET`)
    assert.equal(
      await failure(bad.json()),
      'Error: request failed: invalid-json'
    )
    const stalled = await fetch(`${uri}/stall?key=SECRET`, { timeout: 50 })
    assert.equal(
      await failure(stalled.json()),
      'Error: request failed: body-timeout'
    )
  })

  it('should return other errors as they are', () => {
    const error = new Error('quota spent')
    assert.equal(hideFetchUrl(error), error)
  })

  it('should give the status and body without the secret', async () => {
    const response = await fetch(`${uri}/?key=SECRET`)
    const error = await makeResponseError('test', response, 'SECRET')
    assert.equal(
      error.message,
      'test returned with status: 403 quota spent for /?key=<hidden>'
    )
  })
})
