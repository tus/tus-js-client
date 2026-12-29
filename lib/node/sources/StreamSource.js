/**
 * readChunk reads a chunk with the given size from the given
 * stream. It will wait until enough data is available to satisfy
 * the size requirement before resolving.
 * Only if the stream ends, the function may resolve with a buffer
 * smaller than the size argument, or an empty buffer if no data is left.
 * Note that we rely on the stream behaving as Node.js documents:
 * https://nodejs.org/api/stream.html#readablereadsize
 */
async function readChunk(stream, size) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.off('error', onError)
      stream.off('readable', onReadable)
      stream.off('end', onEnd)
    }

    const onError = (err) => {
      cleanup()
      reject(err)
    }

    const onReadable = () => {
      // TODO: Node requires size to be less than 1GB. Add a validation for that
      const chunk = stream.read(size)

      if (chunk !== null) {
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
export default class StreamSource {
  constructor(stream) {
    this._stream = stream

    // Setting the size to null indicates that we have no calculation available
    // for how much data this stream will emit requiring the user to specify
    // it manually (see the `uploadSize` option).
    this.size = null

    this._buf = Buffer.alloc(0)
    this._bufPos = 0

    this._ended = false
    this._error = null

    // Settles once all previous slice calls are done. It never rejects.
    this._previousSlices = Promise.resolve()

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
  slice(start, end) {
    const result = this._previousSlices.then(() => this._slice(start, end))
    this._previousSlices = result.catch(() => {})
    return result
  }

  async _slice(start, end) {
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

    const value = buffer.subarray(0, requestedSize)
    value.size = value.length
    return {
      value,
      done: this._ended && value.length === buffer.length,
      // The position up to which data has been read from the stream.
      bufferedEnd: start + buffer.length,
    }
  }

  close() {
    this._stream.destroy()
  }
}
