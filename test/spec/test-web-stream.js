import { Upload } from 'tus-js-client'
import { assertPauseWhileReading, TestHttpStack, wait, waitableFunction } from './helpers/utils.js'

describe('tus', () => {
  describe('#Upload', () => {
    describe('uploading data from a Web Stream ReadableStream', () => {
      function makeReader(content, readSize = content.length) {
        let remainingData = new TextEncoder().encode(content)
        return new ReadableStream({
          pull(controller) {
            if (remainingData.length > 0) {
              const chunk = remainingData.subarray(0, readSize)
              remainingData = remainingData.subarray(readSize)
              controller.enqueue(chunk)
            } else {
              controller.close()
            }
          },
        })
      }

      async function assertReaderUpload({ readSize, chunkSize }) {
        const reader = makeReader('hello world', readSize)

        const testStack = new TestHttpStack()
        const options = {
          httpStack: testStack,
          endpoint: 'http://tus.io/uploads',
          chunkSize,
          onProgress: waitableFunction('onProgress'),
          onSuccess: waitableFunction('onSuccess'),
          fingerprint() {},
          uploadLengthDeferred: true,
        }
        spyOn(options, 'fingerprint').and.resolveTo('fingerprinted')

        const upload = new Upload(reader, options)
        upload.start()

        expect(options.fingerprint).toHaveBeenCalledWith(reader, upload.options)

        let req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/uploads')
        expect(req.method).toBe('POST')
        expect(req.requestHeaders['Upload-Length']).toBe(undefined)
        expect(req.requestHeaders['Upload-Defer-Length']).toBe('1')

        req.respondWith({
          status: 201,
          responseHeaders: {
            Location: 'http://tus.io/uploads/blargh',
          },
        })

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/uploads/blargh')
        expect(req.method).toBe('PATCH')
        expect(req.requestHeaders['Upload-Offset']).toBe('0')
        expect(req.requestHeaders['Upload-Length']).toBe('11')
        expect(req.requestHeaders['Content-Type']).toBe('application/offset+octet-stream')
        expect(req.bodySize).toBe(11)

        req.respondWith({
          status: 204,
          responseHeaders: {
            'Upload-Offset': '11',
          },
        })

        await options.onProgress.toBeCalled()
        expect(options.onProgress).toHaveBeenCalledWith(0, 11)

        await options.onSuccess.toBeCalled()
        expect(upload.url).toBe('http://tus.io/uploads/blargh')
        expect(options.onProgress).toHaveBeenCalledWith(11, 11)
      }

      it('should upload data', async () => {
        await assertReaderUpload({ chunkSize: 100, readSize: 100 })
      })

      it('should read multiple times from the reader', async () => {
        await assertReaderUpload({ chunkSize: 100, readSize: 6 })
      })

      it('should send all data when resumed with a smaller chunk size', async () => {
        let controller
        const input = new ReadableStream({
          start(c) {
            controller = c
          },
        })
        const testStack = new TestHttpStack()
        const options = {
          httpStack: testStack,
          endpoint: '/uploads',
          chunkSize: 10,
          uploadLengthDeferred: true,
          onSuccess: waitableFunction('onSuccess'),
        }

        const upload = new Upload(input, options)
        upload.start()
        let req = await testStack.nextRequest()
        req.respondWith({ status: 201, responseHeaders: { Location: '/uploads/blargh' } })
        await wait(10)

        // The paused run reads all of the data, which is more than one of the new chunks.
        upload.abort()
        controller.enqueue(new TextEncoder().encode('ABCDEFGH'))
        controller.close()
        await wait(10)
        upload.options.chunkSize = 5
        upload.start()

        req = await testStack.nextRequest()
        expect(req.method).toBe('HEAD')
        req.respondWith({
          status: 200,
          responseHeaders: { 'Upload-Offset': '0', 'Upload-Defer-Length': '1' },
        })

        for (const [offset, content, length] of [
          [0, 'ABCDE', undefined],
          [5, 'FGH', '8'],
        ]) {
          req = await testStack.nextRequest()
          expect(req.requestHeaders['Upload-Offset']).toBe(`${offset}`)
          expect(req.requestHeaders['Upload-Length']).toBe(length)
          expect(new TextDecoder().decode(req.body)).toBe(content)
          req.respondWith({
            status: 204,
            responseHeaders: { 'Upload-Offset': `${offset + content.length}` },
          })
        }
        await options.onSuccess.toBeCalled()
      })

      it('should not lose data when paused while waiting for the stream', async () => {
        let controller
        const input = new ReadableStream({
          start(c) {
            controller = c
          },
        })
        const testStack = new TestHttpStack()
        const options = {
          httpStack: testStack,
          endpoint: '/uploads',
          chunkSize: 5,
          uploadSize: 10,
          onSuccess: waitableFunction('onSuccess'),
          onError: waitableFunction('onError'),
        }

        const upload = new Upload(input, options)
        await assertPauseWhileReading(upload, testStack, (data) =>
          controller.enqueue(new TextEncoder().encode(data)),
        )

        await options.onSuccess.toBeCalled()
        expect(options.onSuccess).toHaveBeenCalledTimes(1)
        expect(options.onError).not.toHaveBeenCalled()
      })

      it('should use multiple PATCH requests', async () => {
        const reader = makeReader('hello world', 1)

        const testStack = new TestHttpStack()
        const options = {
          httpStack: testStack,
          endpoint: 'http://tus.io/uploads',
          chunkSize: 6,
          onProgress: waitableFunction('onProgress'),
          onSuccess: waitableFunction('onSuccess'),
          fingerprint() {},
          uploadLengthDeferred: true,
        }
        spyOn(options, 'fingerprint').and.resolveTo('fingerprinted')

        const upload = new Upload(reader, options)
        upload.start()

        expect(options.fingerprint).toHaveBeenCalledWith(reader, upload.options)

        let req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/uploads')
        expect(req.method).toBe('POST')
        expect(req.requestHeaders['Upload-Length']).toBe(undefined)
        expect(req.requestHeaders['Upload-Defer-Length']).toBe('1')

        req.respondWith({
          status: 201,
          responseHeaders: {
            Location: 'http://tus.io/uploads/blargh',
          },
        })

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/uploads/blargh')
        expect(req.method).toBe('PATCH')
        expect(req.requestHeaders['Upload-Offset']).toBe('0')
        expect(req.requestHeaders['Content-Type']).toBe('application/offset+octet-stream')
        expect(req.bodySize).toBe(6)

        req.respondWith({
          status: 204,
          responseHeaders: {
            'Upload-Offset': '6',
          },
        })

        await options.onProgress.toBeCalled()
        expect(options.onProgress).toHaveBeenCalledWith(6, null)

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/uploads/blargh')
        expect(req.method).toBe('PATCH')
        expect(req.requestHeaders['Tus-Resumable']).toBe('1.0.0')
        expect(req.requestHeaders['Upload-Offset']).toBe('6')
        expect(req.requestHeaders['Upload-Length']).toBe('11')
        expect(req.requestHeaders['Content-Type']).toBe('application/offset+octet-stream')
        expect(req.bodySize).toBe(5)

        req.respondWith({
          status: 204,
          responseHeaders: {
            'Upload-Offset': '11',
          },
        })

        await options.onSuccess.toBeCalled()
        expect(upload.url).toBe('http://tus.io/uploads/blargh')
        expect(options.onProgress).toHaveBeenCalledWith(11, 11)
      })

      it('should retry the POST request', async () => {
        const reader = makeReader('hello world', 1)

        const testStack = new TestHttpStack()
        const options = {
          httpStack: testStack,
          endpoint: 'http://tus.io/files/',
          chunkSize: 11,
          retryDelays: [10, 10, 10],
          onSuccess: waitableFunction('onSuccess'),
          uploadLengthDeferred: true,
        }

        const upload = new Upload(reader, options)
        upload.start()

        let req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/files/')
        expect(req.method).toBe('POST')

        req.respondWith({
          status: 500,
        })

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/files/')
        expect(req.method).toBe('POST')

        req.respondWith({
          status: 201,
          responseHeaders: {
            Location: '/files/foo',
          },
        })

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/files/foo')
        expect(req.method).toBe('PATCH')

        req.respondWith({
          status: 204,
          responseHeaders: {
            'Upload-Offset': '11',
          },
        })

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/files/foo')
        expect(req.method).toBe('PATCH')
        expect(req.requestHeaders['Upload-Length']).toBe('11')

        req.respondWith({
          status: 204,
          responseHeaders: {
            'Upload-Offset': '11',
          },
        })

        await options.onSuccess.toBeCalled()
      })

      it('should retry the first PATCH request', async () => {
        const reader = makeReader('hello world', 1)

        const testStack = new TestHttpStack()
        const options = {
          httpStack: testStack,
          endpoint: 'http://tus.io/files/',
          chunkSize: 11,
          retryDelays: [10, 10, 10],
          onSuccess: waitableFunction('onSuccess'),
          uploadLengthDeferred: true,
        }

        const upload = new Upload(reader, options)
        upload.start()

        let req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/files/')
        expect(req.method).toBe('POST')
        expect(req.requestHeaders['Upload-Defer-Length']).toBe('1')

        req.respondWith({
          status: 201,
          responseHeaders: {
            Location: '/files/foo',
          },
        })

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/files/foo')
        expect(req.method).toBe('PATCH')

        req.respondWith({
          status: 500,
        })

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/files/foo')
        expect(req.method).toBe('HEAD')

        req.respondWith({
          status: 204,
          responseHeaders: {
            'Upload-Offset': '0',
            'Upload-Defer-Length': '1',
          },
        })

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/files/foo')
        expect(req.method).toBe('PATCH')

        req.respondWith({
          status: 204,
          responseHeaders: {
            'Upload-Offset': '11',
          },
        })

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/files/foo')
        expect(req.method).toBe('PATCH')
        expect(req.requestHeaders['Upload-Length']).toBe('11')

        req.respondWith({
          status: 204,
          responseHeaders: {
            'Upload-Offset': '11',
          },
        })

        await options.onSuccess.toBeCalled()
      })

      it('should retry following PATCH requests', async () => {
        const reader = makeReader('hello world there!')

        const testStack = new TestHttpStack()
        const options = {
          httpStack: testStack,
          endpoint: 'http://tus.io/files/',
          chunkSize: 6,
          retryDelays: [10, 10, 10],
          onSuccess: waitableFunction('onSuccess'),
          uploadLengthDeferred: true,
        }

        const upload = new Upload(reader, options)
        upload.start()

        let req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/files/')
        expect(req.method).toBe('POST')
        expect(req.requestHeaders['Upload-Defer-Length']).toBe('1')

        req.respondWith({
          status: 201,
          responseHeaders: {
            Location: '/files/foo',
          },
        })

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/files/foo')
        expect(req.method).toBe('PATCH')

        req.respondWith({
          status: 204,
          responseHeaders: {
            'Upload-Offset': '6',
          },
        })

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/files/foo')
        expect(req.method).toBe('PATCH')

        req.respondWith({
          status: 500,
        })

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/files/foo')
        expect(req.method).toBe('HEAD')

        req.respondWith({
          status: 204,
          responseHeaders: {
            'Upload-Offset': '6',
            'Upload-Defer-Length': '1',
          },
        })

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/files/foo')
        expect(req.method).toBe('PATCH')

        req.respondWith({
          status: 204,
          responseHeaders: {
            'Upload-Offset': '12',
          },
        })

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/files/foo')
        expect(req.method).toBe('PATCH')

        req.respondWith({
          status: 204,
          responseHeaders: {
            'Upload-Offset': '18',
          },
        })

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/files/foo')
        expect(req.method).toBe('PATCH')
        expect(req.requestHeaders['Upload-Length']).toBe('18')

        req.respondWith({
          status: 204,
          responseHeaders: {
            'Upload-Offset': '18',
          },
        })

        await options.onSuccess.toBeCalled()
      })

      it('should throw an error if the source provides less data than uploadSize', async () => {
        const reader = makeReader('hello world')

        const testStack = new TestHttpStack()
        const options = {
          httpStack: testStack,
          uploadSize: 100,
          chunkSize: 100,
          endpoint: 'http://tus.io/uploads',
          retryDelays: [],
          onError: waitableFunction('onError'),
        }

        const upload = new Upload(reader, options)
        upload.start()
        const req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/uploads')
        expect(req.method).toBe('POST')
        expect(req.requestHeaders['Tus-Resumable']).toBe('1.0.0')

        req.respondWith({
          status: 204,
          responseHeaders: {
            Location: 'http://tus.io/uploads/foo',
          },
        })

        const err = await options.onError.toBeCalled()
        expect(err.message).toBe(
          'tus: failed to upload chunk at offset 0, caused by Error: upload was configured with a size of 100 bytes, but the source is done after 11 bytes, originated from request (method: PATCH, url: http://tus.io/uploads/foo, response code: n/a, response text: n/a, request id: n/a)',
        )
      })

      it('should upload data correctly when using a non zero starting offset', async () => {
        const reader = makeReader('hello world', 1)

        const testStack = new TestHttpStack()
        const options = {
          httpStack: testStack,
          uploadUrl: 'http://tus.io/uploads/fileid',
          retryDelays: [],
          chunkSize: 6,
          uploadLengthDeferred: true,
          onSuccess: waitableFunction('onSuccess'),
        }

        const upload = new Upload(reader, options)
        upload.start()

        let req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/uploads/fileid')
        expect(req.method).toBe('HEAD')
        expect(req.requestHeaders['Tus-Resumable']).toBe('1.0.0')

        // Respond with a non zero offset to test that the stream that is created
        // for the reader returns the correct data and ignores the data in the stream
        // before the offset.
        req.respondWith({
          status: 200,
          responseHeaders: {
            'Upload-Offset': '6',
            'Upload-Defer-Length': '1',
          },
        })

        req = await testStack.nextRequest()
        expect(req.url).toBe('http://tus.io/uploads/fileid')
        expect(req.method).toBe('PATCH')
        expect(req.requestHeaders['Upload-Length']).toBe('11')
        expect(req.requestHeaders['Upload-Offset']).toBe('6')
        expect(req.requestHeaders['Content-Type']).toBe('application/offset+octet-stream')
        expect(req.body.length).toBe(5)
        const bodyText = new TextDecoder().decode(req.body)
        expect(bodyText).toBe('world')

        req.respondWith({
          status: 204,
          responseHeaders: {
            'Upload-Offset': '11',
          },
        })

        await options.onSuccess.toBeCalled()
      })
    })
  })
})
