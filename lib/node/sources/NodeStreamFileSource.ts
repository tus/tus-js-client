import type { Readable } from 'node:stream'
import type { FileSource } from '../../options.js'

/**
 * readChunk reads a chunk with the given size from the given
 * stream. It will wait until enough data is available to satisfy
 * the size requirement before resolving.
 * Only if the stream ends, the function may resolve with a buffer
 * smaller than the size argument, or an empty buffer if no data is left.
 * Note that we rely on the stream behaving as Node.js documents:
 * https://nodejs.org/api/stream.html#readablereadsize
 */
function readChunk(stream: Readable, size: number) {
  return new Promise<Buffer>((resolve, reject) => {
    const cleanup = () => {
      stream.off('error', onError)
      stream.off('readable', onReadable)
      stream.off('end', onEnd)
    }

    const onError = (err: Error) => {
      cleanup()
      reject(err)
    }

    const onReadable = () => {
      // TODO: Node requires size to be less than 1GB. Add a validation for that
      const chunk = stream.read(size)

      if (chunk != null) {
        cleanup()
        resolve(chunk)
      }
    }

    // If no data is left, `read()` only returns null. Settle nonetheless, because
    // later slice calls wait for this read.
    const onEnd = () => {
      cleanup()
      resolve(Buffer.alloc(0))
    }

    stream.once('error', onError)
    stream.on('readable', onReadable)
    stream.once('end', onEnd)
  })
}

/**
 * StreamSource provides an interface to obtain slices of a Readable stream for
 * various ranges.
 * It will buffer read data, to allow for following pattern:
 * - Call slice(startA, endA) will buffer the data of the requested range
 * - Call slice(startB, endB) will return data from the buffer if startA <= startB <= endA.
 *   If endB > endA, it will also consume new data from the stream.
 * Note that it is forbidden to call with startB < startA or startB > endA. In other words,
 * the slice calls cannot seek back and must not skip data from the stream.
 */
// TODO: Consider converting the node stream in a web stream. Then we can share the stream
// handling between browsers and node.js.
export class NodeStreamFileSource implements FileSource {
  // Setting the size to null indicates that we have no calculation available
  // for how much data this stream will emit requiring the user to specify
  // it manually (see the `uploadSize` option).
  size = null

  private _stream: Readable

  private _buf = Buffer.alloc(0)

  private _bufPos = 0

  private _ended = false

  private _error: Error | null = null

  // Settles once all previous slice calls are done. It never rejects.
  private _previousSlices: Promise<unknown> = Promise.resolve()

  constructor(stream: Readable) {
    this._stream = stream

    stream.pause()
    stream.on('end', () => {
      this._ended = true
    })
    stream.on('error', (err) => {
      this._error = err
    })
  }

  // If an upload is paused while it waits for data, its slice call stays pending and
  // the resumed upload requests the same range again. Slice calls must therefore run
  // one after another, so the later call finds the data in the buffer. Otherwise, each
  // call would take a different chunk from the stream for the same range.
  slice(start: number, end: number) {
    const result = this._previousSlices.then(() => this._slice(start, end))
    this._previousSlices = result.catch(() => {})
    return result
  }

  private async _slice(start: number, end: number) {
    // Fail fast if the caller requests a proportion of the data which is not
    // available any more.
    if (start < this._bufPos) {
      throw new Error('cannot slice from position which we already seeked away')
    }

    if (start > this._bufPos + this._buf.length) {
      throw new Error('slice start is outside of buffer (currently not implemented)')
    }

    if (this._error) {
      throw this._error
    }

    // Drop the data before `start`, which will not be requested again.
    let buffer = this._buf.subarray(start - this._bufPos)

    // If we could not satisfy the slice request from the buffer only, read more data from
    // the stream and add it to the buffer. If the stream has ended already, read calls would
    // not finish.
    const requestedSize = end - start
    if (!this._ended && requestedSize > buffer.length) {
      const newChunk = await readChunk(this._stream, requestedSize - buffer.length)
      buffer = Buffer.concat([buffer, newChunk])
    }

    // Important: Store all of the read data, so consecutive slice calls can access the same
    // data. It can be more than requested, e.g. if the stream is in object mode.
    this._buf = buffer
    this._bufPos = start

    const value: Buffer & { size?: number } = buffer.subarray(0, requestedSize)
    const size = value.length
    return {
      value,
      size,
      done: this._ended && size === buffer.length,
      bufferedEnd: start + buffer.length,
    }
  }

  close() {
    this._stream.destroy()
  }
}
