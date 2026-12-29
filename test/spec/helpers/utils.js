const isBrowser = typeof window !== 'undefined'
const isNode = !isBrowser

/**
 * Obtain a platform specific buffer object, which can be
 * handled by tus-js-client.
 */
function getBlob(str) {
  if (isNode) {
    return Buffer.from(str)
  }
  return new Blob(str.split(''))
}

/**
 * Create a promise and obtain the resolve/reject functions
 * outside of the Promise callback.
 */
function flatPromise() {
  let resolveFn
  let rejectFn
  const p = new Promise((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })

  return [p, resolveFn, rejectFn]
}

/**
 * Create a spy-able function which resolves a Promise
 * once it is called.
 */
function waitableFunction(name = 'func') {
  const [promise, resolve] = flatPromise()
  const fn = jasmine.createSpy(name, resolve).and.callThrough()

  fn.toBeCalled = promise
  return fn
}

/**
 * Create a Promise that resolves after the specified duration.
 */
function wait(delay) {
  return new Promise((resolve) => setTimeout(resolve, delay, 'timed out'))
}

/**
 * TestHttpStack implements the HTTP stack interface for tus-js-client
 * and can be used to assert outgoing requests and respond with mock data.
 */
class TestHttpStack {
  constructor() {
    this._pendingRequests = []
    this._pendingWaits = []
  }

  createRequest(method, url) {
    return new TestRequest(method, url, (req) => {
      if (this._pendingWaits.length >= 1) {
        const handler = this._pendingWaits.shift()
        handler(req)
        return
      }

      this._pendingRequests.push(req)
    })
  }

  nextRequest() {
    if (this._pendingRequests.length >= 1) {
      return Promise.resolve(this._pendingRequests.shift())
    }

    return new Promise((resolve) => {
      this._pendingWaits.push(resolve)
    })
  }
}

class TestRequest {
  constructor(method, url, onRequestSend) {
    this.method = method
    this.url = url
    this.requestHeaders = {}
    this.body = null

    this._onRequestSend = onRequestSend
    this._onProgress = () => {}
    ;[this._requestPromise, this._resolveRequest, this._rejectRequest] = flatPromise()
  }

  getMethod() {
    return this.method
  }

  getURL() {
    return this.url
  }

  setHeader(header, value) {
    this.requestHeaders[header] = value
  }

  getHeader(header) {
    return this.requestHeaders[header] || null
  }

  setProgressHandler(progressHandler) {
    this._onProgress = progressHandler
  }

  send(body = null) {
    this._sent = true
    this.body = body

    if (body) {
      this._onProgress(0)
      this._onProgress(body.length || body.size || 0)
    }

    this._onRequestSend(this)
    return this._requestPromise
  }

  abort() {
    // Like in the real HTTP stacks, aborting has no effect if the request was not sent yet.
    if (this._sent) this._rejectRequest(new Error('request aborted'))
  }

  getUnderlyingObject() {
    throw new Error('not implemented')
  }

  respondWith(resData) {
    resData.responseHeaders = resData.responseHeaders || {}

    const res = new TestResponse(resData)
    this._resolveRequest(res)
  }

  responseError(err) {
    this._rejectRequest(err)
  }
}

class TestResponse {
  constructor(res) {
    this._response = res
  }

  getStatus() {
    return this._response.status
  }

  getHeader(header) {
    return this._response.responseHeaders[header]
  }

  getBody() {
    return this._response.responseText
  }

  getUnderlyingObject() {
    throw new Error('not implemented')
  }
}

/**
 * Pause and resume an upload of 10 bytes in chunks of 5 bytes, while it is waiting for its
 * source to provide data. Asserts that every byte is sent exactly once and in order.
 * `write` must make more data available in the upload's source.
 */
async function assertPauseWhileReading(upload, testStack, write) {
  upload.start()

  let req = await testStack.nextRequest()
  expect(req.method).toBe('POST')
  req.respondWith({ status: 201, responseHeaders: { Location: 'http://tus.io/uploads/blargh' } })

  // Wait until the upload is reading from its source, before pausing.
  await wait(10)
  upload.abort()
  upload.start()

  req = await testStack.nextRequest()
  expect(req.method).toBe('HEAD')
  req.respondWith({
    status: 200,
    responseHeaders: { 'Upload-Offset': '0', 'Upload-Length': '10' },
  })
  await wait(10)

  write('ABCDE')
  req = await Promise.race([testStack.nextRequest(), wait(200)])
  expect(req).not.toBe('timed out')
  // The paused run must not send the data as well.
  expect(await Promise.race([testStack.nextRequest(), wait(50)])).toBe('timed out')
  // Drop the waiting call from the previous line.
  testStack._pendingWaits.length = 0

  write('FGHIJ')
  for (const [offset, content] of [
    [0, 'ABCDE'],
    [5, 'FGHIJ'],
  ]) {
    if (offset > 0) req = await testStack.nextRequest()
    expect(req.method).toBe('PATCH')
    expect(req.requestHeaders['Upload-Offset']).toBe(`${offset}`)
    expect(new TextDecoder().decode(req.body)).toBe(content)
    req.respondWith({ status: 204, responseHeaders: { 'Upload-Offset': offset + 5 } })
  }
}

module.exports = {
  assertPauseWhileReading,
  TestHttpStack,
  TestResponse,
  waitableFunction,
  wait,
  getBlob,
}
