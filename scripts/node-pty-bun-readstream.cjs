/*
MIT License

Copyright (c) 2026 DeepSeek
Copyright (c) 2026 DeepSeek Harness (Bun Edition) Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
// Reused from maci0/dsh-bun scripts/node-pty-bun-readstream.cjs.
const fs = require("node:fs");

const DEFAULT_MIN_DELAY_MS = 1;
const DEFAULT_MAX_DELAY_MS = 32;
const DEFAULT_FAST_POLLS = 3;

// Bun's tty stream closes the PTY on EAGAIN; retry reads without closing the master.
exports.createReadStream = (masterFd, options) => {
  const fsImpl = options?.fs ?? fs;
  const minDelayMs = options?.minDelayMs ?? DEFAULT_MIN_DELAY_MS;
  const maxDelayMs = options?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const fastPolls = options?.fastPolls ?? DEFAULT_FAST_POLLS;
  const schedule = options?.setTimeout ?? setTimeout;
  const cancelSchedule = options?.clearTimeout ?? clearTimeout;

  let stream;
  let closed = false;
  let timer = null;
  let pendingRead = null;
  let pendingCallback = null;
  let pendingBuffer = null;
  let consecutiveEagain = 0;
  let currentDelayMs = minDelayMs;

  const resetBackoff = () => {
    consecutiveEagain = 0;
    currentDelayMs = minDelayMs;
  };

  const cancelPending = () => {
    closed = true;
    if (timer !== null) {
      cancelSchedule(timer);
      timer = null;
    }
    pendingRead = null;
    if (pendingCallback !== null) {
      const cb = pendingCallback;
      const buf = pendingBuffer;
      pendingCallback = null;
      pendingBuffer = null;
      cb(null, 0, buf);
    }
  };

  stream = fs.createReadStream(null, {
    fd: masterFd,
    autoClose: true,
    fs: {
      close(fd, callback) {
        cancelPending();
        fsImpl.close(fd, callback);
      },
      read(fd, buffer, offset, length, position, callback) {
        pendingCallback = callback;
        pendingBuffer = buffer;
        const finish = (error, bytesRead, data) => {
          if (pendingCallback === null) return;
          const cb = pendingCallback;
          pendingCallback = null;
          pendingBuffer = null;
          pendingRead = null;
          cb(error, bytesRead, data);
        };
        const read = () => {
          if (stream.destroyed || closed) {
            finish(null, 0, buffer);
            return;
          }
          fsImpl.read(fd, buffer, offset, length, position, (error, bytesRead, data) => {
            if (stream.destroyed || closed) {
              finish(null, 0, buffer);
              return;
            }
            if (error?.code === "EAGAIN" || error?.code === "EWOULDBLOCK") {
              consecutiveEagain += 1;
              if (consecutiveEagain > fastPolls) {
                currentDelayMs = Math.min(maxDelayMs, currentDelayMs * 2);
              }
              let fired = false;
              pendingRead = read;
              const handle = schedule(() => {
                fired = true;
                timer = null;
                pendingRead = null;
                read();
              }, currentDelayMs);
              if (!fired) timer = handle;
              return;
            }
            if (!error && bytesRead > 0) {
              resetBackoff();
            }
            finish(error, bytesRead, data);
          });
        };
        read();
      },
    },
  });

  const destroy = stream.destroy;
  stream.destroy = function (error) {
    const result = destroy.call(this, error);
    // When polling is paused there is no in-flight fs.read to finish the stream.
    if (timer !== null) cancelPending();
    return result;
  };
  stream.once("close", cancelPending);
  stream.wake = () => {
    if (stream.destroyed || closed) return;
    resetBackoff();
    if (timer !== null) {
      cancelSchedule(timer);
      timer = null;
      const read = pendingRead;
      pendingRead = null;
      if (read) read();
    }
  };

  return stream;
};
