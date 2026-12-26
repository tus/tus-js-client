import crypto from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import stream from 'node:stream'
import { text } from 'node:stream/consumers'
import intoStream from 'into-stream'
import temp from 'temp'
import { canStoreURLs, defaultOptions, Upload } from 'tus-js-client'
import { FileUrlStorage } from 'tus-js-client/node/FileUrlStorage'
import { NodeHttpStack } from 'tus-js-client/node/NodeHttpStack'
import { NodeStreamFileSource } from 'tus-js-client/node/sources/NodeStreamFileSource'
import { assertUrlStorage } from './helpers/assertUrlStorage.js'
import { assertPauseWhileReading, TestHttpStack, wait, waitableFunction } from './helpers/utils.js'

describe('tus', () => {
  describe('#canStoreURLs', () => {
    it('should be true', () => {
      expect(canStoreURLs).toBe(true)
    })
  })

  describe('#Upload', () => {
    it('should accept Buffers', async () => {
      const buffer = Buffer.from('hello world')
      const options = {
        httpStack: new TestHttpStack(),
        endpoint: '/uploads',
        chunkSize: 7,
      }

      await expectHelloWorldUpload(buffer, options)
    })

    describe('uploading from a Node.js stream', () => {
      it('should reject streams without specifying the size', async () => {
        const input = new stream.PassThrough()
        const options = {
          endpoint: '/uploads',
          chunkSize: 100,
          onError: waitableFunction('onError'),
        }

        const upload = new Upload(input, options)
        upload.start()

        const err = await options.onError.toBeCalled()
        expect(err.message).toBe(
          "tus: cannot automatically derive upload's size from input. Specify it manually using the `uploadSize` option or use the `uploadLengthDeferred` option",
        )
      })

      it('should reject streams without specifying the chunkSize', async () => {
        const input = new stream.PassThrough()
        const options = {
          endpoint: '/uploads',
          onError: waitableFunction('onError'),
        }

        const upload = new Upload(input, options)
        upload.start()

        const err = await options.onError.toBeCalled()
        expect(err.message).toBe(
          'cannot create source for stream without a finite value for the `chunkSize` option; specify a chunkSize to control the memory consumption',
        )
      })

      it('should accept Readable streams', async () => {
        const input = new stream.PassThrough()
        const options = {
          httpStack: new TestHttpStack(),
          endpoint: '/uploads',
          chunkSize: 7,
          uploadSize: 11,
        }

        input.end('hello WORLD')
        await expectHelloWorldUpload(input, options)
      })

      it('should accept stream-like objects', async () => {
        // This function returns an object that works like a stream but does not inherit stream.Readable
        const input = intoStream('hello WORLD')
        const options = {
          httpStack: new TestHttpStack(),
          endpoint: '/uploads',
          chunkSize: 7,
          uploadSize: 11,
        }

        await expectHelloWorldUpload(input, options)
      })

      it('should accept Readable streams with deferred size', async () => {
        const input = new stream.PassThrough()
        const options = {
          httpStack: new TestHttpStack(),
          endpoint: '/uploads',
          chunkSize: 7,
          uploadLengthDeferred: true,
        }

        input.end('hello WORLD')
        await expectHelloWorldUpload(input, options)
      })

      it('should not lose data when paused while waiting for the stream', async () => {
        const input = new stream.PassThrough()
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
        await assertPauseWhileReading(upload, testStack, (data) => input.write(data))

        await options.onSuccess.toBeCalled()
        expect(options.onSuccess).toHaveBeenCalledTimes(1)
        expect(options.onError).not.toHaveBeenCalled()
      })

      for (const uploadDataDuringCreation of [false, true]) {
        it(`should throw an error without retrying if an object exceeds uploadSize (uploadDataDuringCreation: ${uploadDataDuringCreation})`, async () => {
          // In object mode, `read` returns entire chunks, regardless of the requested size.
          const input = new stream.PassThrough({ objectMode: true })
          input.write(Buffer.from('hello world'))
          const testStack = new TestHttpStack()
          const options = {
            httpStack: testStack,
            endpoint: '/uploads',
            chunkSize: 100,
            uploadSize: 5,
            uploadDataDuringCreation,
            retryDelays: [0],
            onError: waitableFunction('onError'),
          }

          const upload = new Upload(input, options)
          upload.start()

          if (!uploadDataDuringCreation) {
            const req = await testStack.nextRequest()
            expect(req.method).toBe('POST')
            req.respondWith({ status: 201, responseHeaders: { Location: '/uploads/blargh' } })
          }

          const err = await Promise.race([options.onError.toBeCalled(), testStack.nextRequest()])
          expect(err).toEqual(
            new Error(
              'tus: upload was configured with a size of 5 bytes, but the source provided at least 11 bytes',
            ),
          )
        })
      }

      for (const chunkSize of [5, 100]) {
        it(`should throw an error if an object exceeds uploadSize when resuming a deferred upload (chunkSize: ${chunkSize})`, async () => {
          const input = new stream.PassThrough({ objectMode: true })
          input.end(Buffer.from('hello world'))
          const testStack = new TestHttpStack()
          const options = {
            httpStack: testStack,
            uploadUrl: '/uploads/blargh',
            chunkSize,
            uploadSize: 5,
          }
          const upload = new Upload(input, options)

          // The limit must also be known if the same upload is started again.
          for (let i = 0; i < 2; i++) {
            upload.options.onError = waitableFunction('onError')
            upload.start()

            const req = await testStack.nextRequest()
            expect(req.method).toBe('HEAD')
            req.respondWith({
              status: 200,
              responseHeaders: { 'Upload-Offset': '0', 'Upload-Defer-Length': '1' },
            })

            const err = await Promise.race([
              upload.options.onError.toBeCalled(),
              testStack.nextRequest(),
            ])
            expect(err.message).toBe(
              'tus: upload was configured with a size of 5 bytes, but the source provided at least 11 bytes',
            )
            // Drop the waiting call from the race above.
            testStack._pendingWaits.length = 0
          }
        })
      }

      it('should only upload uploadSize bytes from a longer stream', async () => {
        const input = new stream.PassThrough()
        input.end('hello world')
        const testStack = new TestHttpStack()
        const options = {
          httpStack: testStack,
          endpoint: '/uploads',
          chunkSize: 100,
          uploadSize: 5,
          onSuccess: waitableFunction('onSuccess'),
        }

        const upload = new Upload(input, options)
        upload.start()

        let req = await testStack.nextRequest()
        req.respondWith({ status: 201, responseHeaders: { Location: '/uploads/blargh' } })

        req = await testStack.nextRequest()
        expect(req.method).toBe('PATCH')
        expect(req.body.toString()).toBe('hello')
        req.respondWith({ status: 204, responseHeaders: { 'Upload-Offset': 5 } })
        await options.onSuccess.toBeCalled()
      })

      it('should throw an error if the source provides less data than uploadSize', async () => {
        const input = new stream.PassThrough()
        input.end('hello world')

        const testStack = new TestHttpStack()
        const options = {
          httpStack: testStack,
          uploadSize: 100,
          chunkSize: 100,
          endpoint: 'http://tus.io/uploads',
          retryDelays: [],
          onError: waitableFunction('onError'),
        }

        const upload = new Upload(input, options)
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
    })

    describe('uploading from a file on disk', () => {
      it('should accept fs.ReadStream', async () => {
        // Create a temporary file
        const path = temp.path()
        fs.writeFileSync(path, 'XXXhello worldXXX')
        const file1 = fs.createReadStream(path, { start: 3, end: 13 })
        expect(await text(file1)).toBe('hello world') // ensure that tus-js-client uploads the same data as fs.createReadStream
        const file2 = fs.createReadStream(path, { start: 3, end: 13 })

        const options = {
          httpStack: new TestHttpStack(),
          endpoint: '/uploads',
          chunkSize: 7,
        }

        await expectHelloWorldUpload(file2, options)
      })

      it('should support parallelUploads', async () => {
        // Create a temporary file
        const path = temp.path()
        fs.writeFileSync(path, 'hello world')
        const file = { path }

        const testStack = new TestHttpStack()

        const options = {
          httpStack: testStack,
          parallelUploads: 2,
          endpoint: 'https://tus.io/uploads',
          onProgress() {},
          onSuccess: waitableFunction(),
        }
        spyOn(options, 'onProgress')

        const upload = new Upload(file, options)
        upload.start()

        // Both parts stat the file and send their creation requests concurrently.
        // Hold every response until both POSTs have arrived. Answering the first
        // one lets its PATCH overtake the other part's POST.
        const creationRequests = []
        while (creationRequests.length < 2) {
          const req = await testStack.nextRequest()
          expect(req.url).toBe('https://tus.io/uploads')
          expect(req.method).toBe('POST')
          expect(req.requestHeaders['Tus-Resumable']).toBe('1.0.0')
          expect(req.requestHeaders['Upload-Concat']).toBe('partial')
          creationRequests.push(req)
        }

        const creationByLength = new Map(
          creationRequests.map((req) => [req.requestHeaders['Upload-Length'], req]),
        )
        expect([...creationByLength.keys()].sort()).toEqual(['5', '6'])

        const locationByLength = {
          5: 'https://tus.io/uploads/upload1',
          6: 'https://tus.io/uploads/upload2',
        }
        for (const [length, req] of creationByLength) {
          req.respondWith({
            status: 201,
            responseHeaders: {
              Location: locationByLength[length],
            },
          })
        }

        // PATCH bodies are sized by reading streams, so these can arrive in either order.
        const patchRequests = []
        while (patchRequests.length < 2) {
          const req = await testStack.nextRequest()
          expect(req.method).toBe('PATCH')
          expect(req.requestHeaders['Tus-Resumable']).toBe('1.0.0')
          expect(req.requestHeaders['Upload-Offset']).toBe('0')
          expect(req.requestHeaders['Content-Type']).toBe('application/offset+octet-stream')
          patchRequests.push(req)
        }

        const patchByUrl = new Map(patchRequests.map((req) => [req.url, req]))
        const patchForLength5 = patchByUrl.get(locationByLength[5])
        const patchForLength6 = patchByUrl.get(locationByLength[6])
        expect(patchForLength5).toBeDefined()
        expect(patchForLength6).toBeDefined()
        expect(patchForLength5.bodySize).toBe(5)
        expect(patchForLength6.bodySize).toBe(6)

        patchForLength5.respondWith({
          status: 204,
          responseHeaders: {
            'Upload-Offset': '5',
          },
        })
        patchForLength6.respondWith({
          status: 204,
          responseHeaders: {
            'Upload-Offset': '6',
          },
        })

        // The concatenation request is sent only after both parts have finished.
        const req = await testStack.nextRequest()
        expect(req.url).toBe('https://tus.io/uploads')
        expect(req.method).toBe('POST')
        expect(req.requestHeaders['Tus-Resumable']).toBe('1.0.0')
        expect(req.requestHeaders['Upload-Length']).toBeUndefined()
        expect(req.requestHeaders['Upload-Concat']).toBe(
          `final;${locationByLength[5]} ${locationByLength[6]}`,
        )

        req.respondWith({
          status: 201,
          responseHeaders: {
            Location: 'https://tus.io/uploads/upload3',
          },
        })

        await options.onSuccess.toBeCalled()

        expect(upload.url).toBe('https://tus.io/uploads/upload3')
        // The first part to finish reading contributes either 5 or 6 bytes.
        // The total is reported once both parts have completed.
        const sawPartialProgress = options.onProgress.calls
          .allArgs()
          .some(([loaded, total]) => total === 11 && (loaded === 5 || loaded === 6))
        expect(sawPartialProgress).toBe(true)
        expect(options.onProgress).toHaveBeenCalledWith(11, 11)
      })

      it('should throw an error if the source provides less data than uploadSize', async () => {
        // Create a temporary file
        const path = temp.path()
        fs.writeFileSync(path, 'hello world')
        const file = { path }

        const testStack = new TestHttpStack()
        const options = {
          httpStack: testStack,
          uploadSize: 100,
          chunkSize: 100,
          endpoint: 'http://tus.io/uploads',
          retryDelays: [],
          onError: waitableFunction('onError'),
        }

        const upload = new Upload(file, options)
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

      describe('closing slices', () => {
        // Slices of a file are streams, which keep the file open until they are read or destroyed.
        // The returned file reader collects them and calls `onSlice` for each one.
        function trackSlices(onSlice = () => {}) {
          const slices = []
          const fileReader = {
            async openFile(...args) {
              const source = await defaultOptions.fileReader.openFile(...args)
              const slice = source.slice.bind(source)
              source.slice = async (...range) => {
                const result = await slice(...range)
                slices.push(result.value)
                onSlice()
                return result
              }
              return source
            },
          }
          return { slices, fileReader }
        }

        for (const parallelUploads of [1, 2]) {
          for (const moment of ['while slicing', 'in onProgress']) {
            it(`should close unsent slices when aborted ${moment} (parallelUploads: ${parallelUploads})`, async () => {
              const path = temp.path()
              fs.writeFileSync(path, 'hello world')

              let paused = false
              const pauseAt = (currentMoment) => {
                if (paused || currentMoment !== moment) return
                paused = true
                upload.abort()
              }

              const testStack = new TestHttpStack()
              const { slices, fileReader } = trackSlices(() => pauseAt('while slicing'))
              const options = {
                httpStack: testStack,
                fileReader,
                parallelUploads,
                endpoint: '/uploads',
                uploadDataDuringCreation: true,
                onProgress: () => pauseAt('in onProgress'),
                onSuccess: waitableFunction('onSuccess'),
              }
              const upload = new Upload(fs.createReadStream(path), options)
              upload.start()
              await wait(50)

              expect(paused).toBe(true)
              expect(slices.length).toBeGreaterThan(0)
              expect(slices.filter((slice) => !slice.destroyed).length).toBe(0)

              // The input itself can still be used for resuming.
              testStack._pendingRequests.length = 0
              upload.start()
              for (let i = 0; i < parallelUploads; i++) {
                const req = await testStack.nextRequest()
                expect(req.method).toBe('POST')
                req.respondWith({
                  status: 201,
                  responseHeaders: {
                    Location: `http://tus.io/uploads/${i}`,
                    'Upload-Offset': req.requestHeaders['Upload-Length'],
                  },
                })
              }
              if (parallelUploads > 1) {
                const req = await testStack.nextRequest()
                expect(req.requestHeaders['Upload-Concat']).toContain('final;')
                req.respondWith({
                  status: 201,
                  responseHeaders: { Location: 'http://tus.io/uploads/final' },
                })
              }
              await options.onSuccess.toBeCalled()
            })
          }

          it(`should not close slices of a custom source (parallelUploads: ${parallelUploads})`, async () => {
            // The slices can share a resource, such as a file descriptor, which only the source may close.
            const slices = []
            const slice = () => {
              const value = stream.Readable.from([Buffer.from('hello')])
              value.path = temp.path()
              fs.writeFileSync(value.path, 'hello')
              slices.push(value)
              return Promise.resolve({ value, size: 5, done: true })
            }
            const options = {
              httpStack: new TestHttpStack(),
              fileReader: {
                // The parts of a parallel upload are opened as well.
                openFile: async (input) => ({
                  size: slices.includes(input) ? 5 : 5 * parallelUploads,
                  slice,
                  close() {},
                }),
              },
              parallelUploads,
              endpoint: '/uploads',
              uploadDataDuringCreation: true,
              retryDelays: null,
              onBeforeRequest: () => Promise.reject(new Error('not ready')),
              onError: waitableFunction('onError'),
            }
            const upload = new Upload({ path: 'custom' }, options)
            upload.start()

            const err = await options.onError.toBeCalled()
            expect(err.message).toContain('not ready')
            await wait(20)
            expect(slices.length).toBeGreaterThan(0)
            expect(slices.filter((value) => value.destroyed).length).toBe(0)
          })

          it(`should close slices if the request cannot be sent (parallelUploads: ${parallelUploads})`, async () => {
            const path = temp.path()
            fs.writeFileSync(path, 'hello world')

            const { slices, fileReader } = trackSlices()
            const options = {
              httpStack: new TestHttpStack(),
              fileReader,
              parallelUploads,
              endpoint: '/uploads',
              uploadDataDuringCreation: true,
              retryDelays: null,
              onBeforeRequest: () => Promise.reject(new Error('not ready')),
              onError: waitableFunction('onError'),
            }
            const upload = new Upload(fs.createReadStream(path), options)
            upload.start()

            const err = await options.onError.toBeCalled()
            expect(err.message).toContain('not ready')
            await wait(50)
            expect(slices.length).toBeGreaterThan(0)
            expect(slices.filter((slice) => !slice.destroyed).length).toBe(0)
          })
        }
      })
    })

    it('should pass through errors from the request', async () => {
      const resErr = new Error('something bad, really!')
      const buffer = Buffer.from('hello world')
      const options = {
        httpStack: new TestHttpStack(),
        endpoint: '/uploads',
        onError: waitableFunction('onError'),
        retryDelays: null,
      }

      const upload = new Upload(buffer, options)
      upload.start()

      const req = await options.httpStack.nextRequest()
      expect(req.url).toBe('/uploads')
      expect(req.method).toBe('POST')

      req.responseError(resErr)

      const err = await options.onError.toBeCalled()
      expect(err.causingError).toBe(resErr)
    })

    it('should resume an upload from a stored url', async () => {
      const storagePath = temp.path()
      fs.writeFileSync(
        storagePath,
        '{"tus::fingerprinted::1337":{"uploadUrl":"http://tus.io/uploads/resuming"}}',
      )
      const storage = new FileUrlStorage(storagePath)
      const input = Buffer.from('hello world')
      const options = {
        httpStack: new TestHttpStack(),
        endpoint: '/uploads',
        fingerprint() {},
        urlStorage: storage,
        onSuccess: waitableFunction('onSuccess'),
      }
      spyOn(options, 'fingerprint').and.resolveTo('fingerprinted')

      const upload = new Upload(input, options)

      const previousUploads = await upload.findPreviousUploads()
      expect(previousUploads).toEqual([
        {
          uploadUrl: 'http://tus.io/uploads/resuming',
          urlStorageKey: 'tus::fingerprinted::1337',
        },
      ])
      upload.resumeFromPreviousUpload(previousUploads[0])

      upload.start()

      expect(options.fingerprint).toHaveBeenCalledWith(input, upload.options)

      let req = await options.httpStack.nextRequest()
      expect(req.url).toBe('http://tus.io/uploads/resuming')
      expect(req.method).toBe('HEAD')
      expect(req.requestHeaders['Tus-Resumable']).toBe('1.0.0')

      req.respondWith({
        status: 204,
        responseHeaders: {
          'Upload-Length': '11',
          'Upload-Offset': '3',
        },
      })

      expect(upload.url).toBe('http://tus.io/uploads/resuming')

      req = await options.httpStack.nextRequest()
      expect(req.url).toBe('http://tus.io/uploads/resuming')
      expect(req.method).toBe('PATCH')
      expect(req.requestHeaders['Tus-Resumable']).toBe('1.0.0')
      expect(req.requestHeaders['Upload-Offset']).toBe('3')
      expect(req.requestHeaders['Content-Type']).toBe('application/offset+octet-stream')
      expect(req.bodySize).toBe(11 - 3)

      req.respondWith({
        status: 204,
        responseHeaders: {
          'Upload-Offset': '11',
        },
      })

      await options.onSuccess.toBeCalled()
    })
  })

  describe('#FileUrlStorage', () => {
    it('should allow storing and retrieving uploads', async () => {
      const storagePath = temp.path()
      const storage = new FileUrlStorage(storagePath)
      await assertUrlStorage(storage)
    })
  })

  describe('#NodeHttpStack', () => {
    it("should allow to pass options to Node's requests", async () => {
      const customAgent = new https.Agent()
      const stack = new NodeHttpStack({
        agent: customAgent,
      })
      const req = stack.createRequest('GET', 'https://tusd.tusdemo.net/')
      await req.send()
      expect(req.getUnderlyingObject().agent).toBe(customAgent)
      expect(req.getUnderlyingObject().agent).not.toBe(https.globalAgent)
    })

    it('should emit progress events when sending a Buffer', async () => {
      // Start a simple HTTP server on a random port that accepts POST requests.
      const server = http.createServer((req, res) => {
        if (req.method === 'POST') {
          req.on('data', () => {})
          req.on('end', () => {
            res.writeHead(200)
            res.end('Data received')
          })
        } else {
          res.writeHead(404)
          res.end('Not found')
        }
      })

      server.listen(0)
      await once(server, 'listening')
      const { port } = server.address()

      const progressEvents = []

      // Send POST request with 20MB of random data
      const randomData = crypto.randomBytes(20 * 1024 * 1024)
      const stack = new NodeHttpStack({})
      const req = stack.createRequest('POST', `http://localhost:${port}`)
      req.setProgressHandler((bytesSent) => progressEvents.push(bytesSent))
      await req.send(randomData)

      server.close()

      // We should have received progress events and at least one event should not be for 0% or 100%.
      expect(progressEvents.length).toBeGreaterThan(0)
      expect(
        progressEvents.some((bytesSent) => bytesSent !== 0 && bytesSent !== randomData.length),
      ).toBeTrue()
    })
  })

  describe('#NodeStreamFileSource', () => {
    it('should slice at different ranges', async () => {
      const input = stream.Readable.from(Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ'), {
        objectMode: false,
      })
      const source = new NodeStreamFileSource(input)

      // Read all data from stream
      let ret = await source.slice(0, 10)
      expect(ret.done).toBe(false)
      expect(ret.value.toString()).toBe('ABCDEFGHIJ')

      // Read data from buffer only
      ret = await source.slice(5, 10)
      expect(ret.done).toBe(false)
      expect(ret.value.toString()).toBe('FGHIJ')

      // Read data from buffer and new data from stream
      ret = await source.slice(5, 15)
      expect(ret.done).toBe(false)
      expect(ret.value.toString()).toBe('FGHIJKLMNO')

      // Error case: start is before previous start
      ret = source.slice(0, 100)
      await expectAsync(ret).toBeRejectedWithError(
        'cannot slice from position which we already seeked away',
      )

      // Error case: start is is outside of buffer
      ret = source.slice(50, 100)
      await expectAsync(ret).toBeRejectedWithError(
        'slice start is outside of buffer (currently not implemented)',
      )

      // Read remaining data from stream
      ret = await source.slice(15, 100)
      expect(ret.done).toBe(true)
      expect(ret.value.toString()).toBe('PQRSTUVWXYZ')

      // Read remaining data from buffer
      ret = await source.slice(20, 100)
      expect(ret.done).toBe(true)
      expect(ret.value.toString()).toBe('UVWXYZ')
    })

    it('should return the same data for overlapping slice calls', async () => {
      const input = new stream.PassThrough()
      const source = new NodeStreamFileSource(input)

      const first = source.slice(0, 5)
      const second = source.slice(0, 5)
      input.write('ABCDE')
      await wait(10)
      input.write('FGHIJ')

      expect((await first).value.toString()).toBe('ABCDE')
      expect((await second).value.toString()).toBe('ABCDE')
      expect((await source.slice(5, 10)).value.toString()).toBe('FGHIJ')
    })

    it('should not block later slice calls if the stream ends without more data', async () => {
      const input = new stream.PassThrough()
      const source = new NodeStreamFileSource(input)

      input.write('ABCDE')
      expect((await source.slice(0, 5)).value.toString()).toBe('ABCDE')

      source.slice(5, 10)
      await wait(10)
      input.end()

      const ret = await Promise.race([source.slice(5, 10), wait(200)])
      expect(ret).toEqual({ value: Buffer.alloc(0), size: 0, done: true, bufferedEnd: 5 })
    })

    it('should keep data if the stream returns more than requested', async () => {
      // In object mode, `read` returns entire chunks, regardless of the requested size.
      const input = new stream.PassThrough({ objectMode: true })
      const source = new NodeStreamFileSource(input)

      const slices = [source.slice(0, 5), source.slice(0, 5), source.slice(5, 10)]
      input.end(Buffer.from('ABCDEFGHIJ'))

      const contents = []
      for (const slice of slices) {
        const { value, size, done } = await slice
        expect(size).toBe(value.length)
        contents.push(value.toString())
        if (contents.length < 3) expect(done).toBe(false)
      }
      expect(contents).toEqual(['ABCDE', 'ABCDE', 'FGHIJ'])
      expect((await source.slice(10, 15)).done).toBe(true)
    })

    it('should not block later slice calls after an error', async () => {
      const input = new stream.PassThrough()
      const source = new NodeStreamFileSource(input)

      const first = source.slice(0, 5)
      const second = source.slice(0, 5)
      input.destroy(new Error('stream failed'))

      await expectAsync(first).toBeRejectedWithError('stream failed')
      await expectAsync(second).toBeRejectedWithError('stream failed')
    })

    it('should pass through errors', async () => {
      // Null as an element in the array causes the stream to emit an error when trying
      // to read. This error should be passed to the caller.
      const input = stream.Readable.from([null])
      const source = new NodeStreamFileSource(input)

      const ret = source.slice(0, 10)
      await expectAsync(ret).toBeRejected({ code: 'ERR_STREAM_NULL_VALUES' })
    })
  })
})

async function expectHelloWorldUpload(input, options) {
  options.httpStack = new TestHttpStack()
  options.onSuccess = waitableFunction('onSuccess')

  const upload = new Upload(input, options)
  upload.start()

  let req = await options.httpStack.nextRequest()
  expect(req.url).toBe('/uploads')
  expect(req.method).toBe('POST')
  if (options.uploadLengthDeferred) {
    expect(req.requestHeaders['Upload-Length']).toBe(undefined)
    expect(req.requestHeaders['Upload-Defer-Length']).toBe('1')
  } else {
    expect(req.requestHeaders['Upload-Length']).toBe('11')
    expect(req.requestHeaders['Upload-Defer-Length']).toBe(undefined)
  }

  req.respondWith({
    status: 201,
    responseHeaders: {
      Location: '/uploads/blargh',
    },
  })

  req = await options.httpStack.nextRequest()
  expect(req.url).toBe('/uploads/blargh')
  expect(req.method).toBe('PATCH')
  expect(req.requestHeaders['Upload-Offset']).toBe('0')
  expect(req.bodySize).toBe(7)

  req.respondWith({
    status: 204,
    responseHeaders: {
      'Upload-Offset': '7',
    },
  })

  req = await options.httpStack.nextRequest()
  expect(req.url).toBe('/uploads/blargh')
  expect(req.method).toBe('PATCH')
  expect(req.requestHeaders['Upload-Offset']).toBe('7')

  if (options.uploadLengthDeferred) {
    expect(req.requestHeaders['Upload-Length']).toBe('11')
  }

  expect(req.bodySize).toBe(4)
  req.respondWith({
    status: 204,
    responseHeaders: {
      'Upload-Offset': '11',
    },
  })

  await options.onSuccess.toBeCalled()
}
