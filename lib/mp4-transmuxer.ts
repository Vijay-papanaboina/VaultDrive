import { createFile, type ISOFile, type MP4BoxBuffer } from "mp4box";

type QueuedSegment = {
  buffer: ArrayBuffer;
  sampleNumber?: number;
  initialization: boolean;
};

type TrackQueue = {
  id: number;
  type: "video" | "audio";
  sourceBuffer: SourceBuffer;
  queue: QueuedSegment[];
  active: QueuedSegment | null;
  pendingRemoveEnd?: number;
  quotaBlocked?: boolean;
  initializationAppended: boolean;
  removeListeners(): void;
};

export type Mp4Transmuxer = {
  append(bytes: Uint8Array, fileOffset: number): number | null;
  seek(time: number): Promise<{ offset: number; time: number }>;
  flush(): void;
  retryQuota(): void;
  finish(): Promise<void>;
  dispose(): void;
  waitForDrain(maxQueuedBytes: number, signal?: AbortSignal): Promise<void>;
  readonly failed: Error | null;
  readonly ready: boolean;
};

function asError(error: unknown, fallback: string) {
  return error instanceof Error ? error : new Error(fallback);
}

export function isQuotaExceededError(error: unknown): boolean {
  return (
    (error instanceof DOMException || error instanceof Error) &&
    error.name === "QuotaExceededError"
  );
}

export function createMp4Transmuxer(
  mediaSource: MediaSource,
  signal: AbortSignal,
  onPlayable: () => void,
  getCurrentTime: () => number = () => 0,
  onFailure?: (error: Error) => void,
): Mp4Transmuxer {
  if (mediaSource.readyState !== "open") throw new Error("Media source is not open");

  const file = createFile() as ISOFile<TrackQueue>;
  const tracks = new Map<number, TrackQueue>();
  const drainWaiters = new Set<() => void>();
  const idleWaiters = new Set<(error: Error) => void>();
  let failure: Error | null = null;
  let configured = false;
  let finishing = false;
  let disposed = false;
  let clearingBuffers = false;
  let playableNotified = false;
  let quotaWaitTime: number | null = null;
  let finishPromise: Promise<void> | null = null;
  let resolveFinish: (() => void) | null = null;
  let rejectFinish: ((error: Error) => void) | null = null;

  const getQueuedBytes = () => {
    let total = 0;
    for (const track of tracks.values()) {
      if (track.active) total += track.active.buffer.byteLength;
      for (const segment of track.queue) total += segment.buffer.byteLength;
    }
    return total;
  };

  const notifyDrain = () => {
    for (const wake of [...drainWaiters]) wake();
  };

  const abortIdleWaiters = (error: Error) => {
    for (const abortWait of [...idleWaiters]) abortWait(error);
    idleWaiters.clear();
  };

  const finishWithError = (error: unknown, fallback: string) => {
    if (failure) return;
    failure = asError(error, fallback);
    abortIdleWaiters(failure);
    notifyDrain();
    rejectFinish?.(failure);
    onFailure?.(failure);
  };

  const isDrained = () =>
    [...tracks.values()].every(
      (track) =>
        !track.active &&
        track.pendingRemoveEnd === undefined &&
        !track.sourceBuffer.updating &&
        track.queue.length === 0,
    );

  const notifyPlayable = () => {
    if (playableNotified || [...tracks.values()].some((track) => !track.initializationAppended)) return;
    playableNotified = true;
    try {
      onPlayable();
    } catch (error) {
      finishWithError(error, "Preview could not start");
    }
  };

  const finishWhenDrained = () => {
    if (!finishing || failure || clearingBuffers || !configured || !isDrained()) return;
    try {
      if (mediaSource.readyState === "open") mediaSource.endOfStream();
      resolveFinish?.();
    } catch (error) {
      finishWithError(error, "Media stream could not finish");
    }
  };

  const startPendingRemove = (track: TrackQueue): boolean => {
    if (
      failure ||
      disposed ||
      track.active ||
      track.sourceBuffer.updating ||
      track.pendingRemoveEnd === undefined ||
      mediaSource.readyState === "closed"
    ) {
      return false;
    }
    const targetEnd = track.pendingRemoveEnd;
    track.pendingRemoveEnd = undefined;
    if (!track.sourceBuffer.buffered.length) return false;
    const start = track.sourceBuffer.buffered.start(0);
    if (!(targetEnd > start + 0.25)) return false;
    try {
      track.sourceBuffer.remove(start, targetEnd);
      return true;
    } catch (error) {
      finishWithError(error, "Media buffer could not be trimmed");
      return true;
    }
  };

  const evictBehindPlayhead = (removeEnd: number): boolean => {
    if (!(removeEnd > 0) || mediaSource.readyState === "closed") return false;
    let scheduled = false;
    for (const track of tracks.values()) {
      if (!track.sourceBuffer.buffered.length) continue;
      const bufferedStart = track.sourceBuffer.buffered.start(0);
      if (!(removeEnd > bufferedStart + 0.25)) continue;
      track.pendingRemoveEnd = Math.max(track.pendingRemoveEnd ?? 0, removeEnd);
      if (!track.active && !track.sourceBuffer.updating) {
        if (startPendingRemove(track)) scheduled = true;
      } else {
        scheduled = true;
      }
    }
    return scheduled;
  };

  let pumpAllTracks: () => void = () => undefined;

  const pump = (track: TrackQueue) => {
    if (failure || disposed || clearingBuffers || track.active || track.sourceBuffer.updating || track.quotaBlocked) return;
    if (startPendingRemove(track)) return;
    if (mediaSource.readyState === "closed") {
      finishWithError(new Error("The media stream closed unexpectedly"), "The media stream closed unexpectedly");
      return;
    }
    const next = track.queue.shift();
    if (!next) {
      notifyDrain();
      finishWhenDrained();
      return;
    }
    track.active = next;
    try {
      track.sourceBuffer.appendBuffer(next.buffer);
    } catch (error) {
      track.active = null;
      if (isQuotaExceededError(error) && !next.initialization) {
        const currentTime = Math.max(0, getCurrentTime());
        track.queue.unshift(next);
        if (evictBehindPlayhead(currentTime - 10) || evictBehindPlayhead(currentTime - 2)) return;
        const hasBufferedMedia = [...tracks.values()].some((item) => item.sourceBuffer.buffered.length > 0);
        if (hasBufferedMedia) {
          // Pause appending cleanly until playback advances past buffered start or a seek clears space.
          track.quotaBlocked = true;
          quotaWaitTime = currentTime;
          notifyDrain();
          return;
        }
      }
      finishWithError(error, "Media segment could not be appended");
    }
  };

  pumpAllTracks = () => {
    for (const track of tracks.values()) pump(track);
  };

  const waitForTrackIdle = (track: TrackQueue) =>
    new Promise<void>((resolve, reject) => {
      if (failure) {
        reject(failure);
        return;
      }
      if (disposed || signal.aborted) {
        reject(new DOMException("Preview was closed", "AbortError"));
        return;
      }
      if (!track.active && !track.sourceBuffer.updating) {
        resolve();
        return;
      }
      if (mediaSource.readyState === "closed") {
        reject(new Error("The media stream closed unexpectedly"));
        return;
      }
      const cleanup = () => {
        track.sourceBuffer.removeEventListener("updateend", updated);
        track.sourceBuffer.removeEventListener("error", errored);
        signal.removeEventListener("abort", aborted);
        idleWaiters.delete(onAbortWait);
      };
      const updated = () => {
        cleanup();
        resolve();
      };
      const errored = () => {
        cleanup();
        reject(new Error("The browser could not update this MP4 stream"));
      };
      const onAbortWait = (error: Error) => {
        cleanup();
        reject(error);
      };
      const aborted = () => onAbortWait(new DOMException("Preview was closed", "AbortError"));
      idleWaiters.add(onAbortWait);
      track.sourceBuffer.addEventListener("updateend", updated, { once: true });
      track.sourceBuffer.addEventListener("error", errored, { once: true });
      signal.addEventListener("abort", aborted, { once: true });
    });

  const clearBufferedMedia = async () => {
    quotaWaitTime = null;
    for (const track of tracks.values()) {
      track.queue.length = 0;
      track.pendingRemoveEnd = undefined;
      track.quotaBlocked = false;
    }
    notifyDrain();
    for (const track of tracks.values()) {
      await waitForTrackIdle(track);
      if (disposed || signal.aborted) throw new DOMException("Preview was closed", "AbortError");
      if (failure) throw failure;
      if (mediaSource.readyState === "closed") throw new Error("The media stream closed unexpectedly");
      if (!track.sourceBuffer.buffered.length) continue;
      const end =
        Number.isFinite(mediaSource.duration) && mediaSource.duration > 0
          ? mediaSource.duration
          : Number.MAX_SAFE_INTEGER;
      track.sourceBuffer.remove(0, end);
      await waitForTrackIdle(track);
    }
  };

  const enqueue = (track: TrackQueue, segment: QueuedSegment) => {
    if (failure || disposed) return;
    track.queue.push(segment);
    pump(track);
  };

  const pruneConsumedStreamBuffers = () => {
    if (!configured) return;
    let minKeepOffset = Infinity;
    for (const fragTrack of file.fragmentedTracks) {
      const trak = fragTrack.trak;
      const nextSample = trak.samples?.[trak.nextSample];
      if (nextSample) {
        minKeepOffset = Math.min(minKeepOffset, nextSample.offset + (nextSample.alreadyRead ?? 0));
      }
    }
    if (!Number.isFinite(minKeepOffset)) return;
    // Preserve buffers referenced by restoreParsePosition() / nextParsePosition when
    // outside an incomplete mdat so fragmented headers spanning chunks cannot be dropped.
    if (!file.hasIncompleteMdat()) {
      if (Number.isFinite(file.lastBoxStartPosition)) {
        minKeepOffset = Math.min(minKeepOffset, file.lastBoxStartPosition);
      }
      if (Number.isFinite(file.nextParsePosition)) {
        minKeepOffset = Math.min(minKeepOffset, file.nextParsePosition);
      }
    }
    const stream = file.stream;
    const activeBuffer = stream.buffer;
    let removed = false;
    for (const buffer of stream.buffers) {
      if (buffer !== activeBuffer && buffer.fileStart + buffer.byteLength <= minKeepOffset) {
        buffer.usedBytes = buffer.byteLength;
        removed = true;
      }
    }
    if (removed) {
      stream.cleanBuffers();
      const activeIndex = stream.buffers.indexOf(activeBuffer);
      if (activeIndex >= 0) {
        stream.bufferIndex = activeIndex;
      } else if (stream.buffers.length) {
        stream.seek(stream.buffers[0].fileStart, true, false);
      } else {
        stream.bufferIndex = -1;
      }
    }
  };

  const addTrack = (id: number, type: string | undefined, codec: string) => {
    if (type !== "video" && type !== "audio") return;
    if ([...tracks.values()].some((existing) => existing.type === type)) return;
    const mime = type === "video" ? `video/mp4; codecs="${codec}"` : `audio/mp4; codecs="${codec}"`;
    if (!MediaSource.isTypeSupported(mime)) return;
    const sourceBuffer = mediaSource.addSourceBuffer(mime);
    const track: TrackQueue = {
      id,
      type,
      sourceBuffer,
      queue: [],
      active: null,
      initializationAppended: false,
      removeListeners: () => undefined,
    };
    const updated = () => {
      const completed = track.active;
      track.active = null;
      if (completed?.initialization) {
        track.initializationAppended = true;
        notifyPlayable();
      }
      if (completed?.sampleNumber !== undefined) {
        try {
          file.releaseUsedSamples(track.id, completed.sampleNumber);
        } catch (error) {
          finishWithError(error, "Media samples could not be released");
          return;
        }
      }
      if (
        completed !== null &&
        !track.queue.length &&
        track.pendingRemoveEnd === undefined &&
        track.sourceBuffer.buffered.length > 0
      ) {
        const currentTime = Math.max(0, getCurrentTime());
        if (currentTime > 60 && track.sourceBuffer.buffered.start(0) < currentTime - 45) {
          track.pendingRemoveEnd = currentTime - 30;
        }
      }
      notifyDrain();
      if (!completed) {
        // An eviction just finished; clear quota pauses and re-pump waiting tracks.
        quotaWaitTime = null;
        for (const item of tracks.values()) item.quotaBlocked = false;
        pumpAllTracks();
      } else {
        pump(track);
      }
      finishWhenDrained();
    };
    const errored = () =>
      finishWithError(
        new Error("The browser could not decode this MP4 stream"),
        "The browser could not decode this MP4 stream",
      );
    sourceBuffer.addEventListener("updateend", updated);
    sourceBuffer.addEventListener("error", errored);
    track.removeListeners = () => {
      sourceBuffer.removeEventListener("updateend", updated);
      sourceBuffer.removeEventListener("error", errored);
    };
    tracks.set(id, track);
    file.setSegmentOptions(id, track, { nbSamples: 30 });
  };

  file.onError = (module, message) => finishWithError(new Error(`${module}: ${message}`), "MP4 parsing failed");
  file.onReady = (info) => {
    if (failure || disposed || configured) return;
    try {
      const hasVideoTrack = info.tracks.some((track) => track.type === "video");
      for (const track of info.tracks) {
        if (track.type === "video" || track.type === "audio") addTrack(track.id, track.type, track.codec);
      }
      if (hasVideoTrack && ![...tracks.values()].some((track) => track.type === "video")) {
        throw new Error("This video codec is not supported by your browser");
      }
      if (!tracks.size) throw new Error("This MP4 has no browser-supported audio or video track");
      configured = true;
      const rawDuration = info.timescale > 0 ? info.duration / info.timescale : NaN;
      const fragDen = info.fragment_duration?.den;
      const fragNum = info.fragment_duration?.num;
      const fragDuration =
        typeof fragDen === "number" && fragDen > 0 && typeof fragNum === "number"
          ? fragNum / fragDen
          : NaN;
      const resolvedDuration =
        Number.isFinite(rawDuration) && rawDuration > 0
          ? rawDuration
          : Number.isFinite(fragDuration) && fragDuration > 0
            ? fragDuration
            : null;
      if (resolvedDuration !== null) {
        mediaSource.duration = resolvedDuration;
      }
      const initializations = file.initializeSegmentation("per-track");
      for (const initialization of initializations) {
        const track = tracks.get(initialization.id);
        if (track) enqueue(track, { buffer: initialization.buffer, initialization: true });
      }
      file.start();
      finishWhenDrained();
    } catch (error) {
      finishWithError(error, "MP4 stream could not be configured");
    }
  };
  file.onSegment = (id, user, buffer, sampleNumber) => {
    enqueue(user, { buffer, sampleNumber, initialization: false });
  };

  const abort = () => finishWithError(new DOMException("Preview was closed", "AbortError"), "Preview was closed");
  const sourceClosed = () => {
    if (!disposed && !signal.aborted) {
      finishWithError(new Error("The media stream closed unexpectedly"), "The media stream closed unexpectedly");
    }
  };
  signal.addEventListener("abort", abort, { once: true });
  mediaSource.addEventListener("sourceclose", sourceClosed);

  return {
    append(bytes, fileOffset) {
      if (failure || disposed || signal.aborted) return null;
      if (!Number.isSafeInteger(fileOffset) || fileOffset < 0) {
        finishWithError(new Error("MP4 byte offset is invalid"), "MP4 parsing failed");
        return null;
      }
      const copy = bytes.slice();
      const buffer = copy.buffer as MP4BoxBuffer;
      buffer.fileStart = fileOffset;
      try {
        // MP4Box treats an empty stream with index -1 as a new file and
        // requires its next buffer to start at byte zero. After metadata
        // discovery, an empty stream can instead mean we evicted used data.
        if (configured && buffer.byteLength > 0 && file.stream.buffers.length === 0) {
          file.stream.bufferIndex = 0;
        }
        const nextOffset = file.appendBuffer(buffer);
        pruneConsumedStreamBuffers();
        return Number.isSafeInteger(nextOffset) && nextOffset >= 0 ? nextOffset : null;
      } catch (error) {
        finishWithError(error, "MP4 parsing failed");
        return null;
      }
    },
    async seek(time) {
      if (failure) throw failure;
      if (disposed || signal.aborted) throw new DOMException("Preview was closed", "AbortError");
      if (!configured) throw new Error("MP4 metadata is not ready for seeking");
      if (!Number.isFinite(time) || time < 0) throw new Error("Requested media time is invalid");
      if (mediaSource.readyState === "closed") throw new Error("The media stream closed unexpectedly");
      try {
        file.stop();
        clearingBuffers = true;
        try {
          await clearBufferedMedia();
        } finally {
          clearingBuffers = false;
        }
        if (failure) throw failure;
        if (disposed || signal.aborted) throw new DOMException("Preview was closed", "AbortError");
        for (const fragTrack of file.fragmentedTracks) {
          const trak = fragTrack.trak;
          const upper = Math.min(trak.samples.length, (trak.nextSample ?? 0) + 1);
          for (let index = Math.max(0, trak.lastValidSample ?? 0); index < upper; index++) {
            file.releaseSample(trak, index);
          }
          trak.lastValidSample = 0;
        }
        const position = file.seek(time, true);
        if (!Number.isSafeInteger(position.offset) || position.offset < 0 || !Number.isFinite(position.time)) {
          throw new Error("MP4Box returned an invalid seek position");
        }
        file.start();
        return position;
      } catch (error) {
        finishWithError(error, "MP4 seeking failed");
        throw failure || asError(error, "MP4 seeking failed");
      }
    },
    flush() {
      if (failure || disposed || signal.aborted || !configured) return;
      try {
        file.flush();
      } catch (error) {
        finishWithError(error, "MP4 flushing failed");
      }
    },
    retryQuota() {
      if (failure || disposed || signal.aborted) return;
      const blockedTracks = [...tracks.values()].filter((track) => track.quotaBlocked);
      if (!blockedTracks.length) return;
      const currentTime = Math.max(0, getCurrentTime());
      if (evictBehindPlayhead(currentTime - 10) || evictBehindPlayhead(currentTime - 2)) {
        quotaWaitTime = null;
        for (const track of blockedTracks) track.quotaBlocked = false;
        return;
      }
      if (quotaWaitTime !== null && currentTime - quotaWaitTime < 2) return;
      quotaWaitTime = null;
      for (const track of blockedTracks) {
        track.quotaBlocked = false;
        pump(track);
      }
    },
    finish() {
      if (finishPromise) return finishPromise;
      finishPromise = new Promise<void>((resolve, reject) => {
        resolveFinish = resolve;
        rejectFinish = reject;
        if (failure) {
          reject(failure);
          return;
        }
        if (disposed) {
          reject(new DOMException("Preview was closed", "AbortError"));
          return;
        }
        finishing = true;
        try {
          file.flush();
        } catch (error) {
          finishWithError(error, "MP4 parsing failed");
          return;
        }
        if (!configured) {
          finishWithError(new Error("The MP4 header could not be read"), "The MP4 header could not be read");
          return;
        }
        finishWhenDrained();
      });
      return finishPromise;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      signal.removeEventListener("abort", abort);
      mediaSource.removeEventListener("sourceclose", sourceClosed);
      for (const track of tracks.values()) {
        track.queue.length = 0;
        track.pendingRemoveEnd = undefined;
        track.removeListeners();
      }
      tracks.clear();
      try {
        file.stop();
      } catch {
        // The parser may not have started yet.
      }
      finishWithError(new DOMException("Preview was closed", "AbortError"), "Preview was closed");
    },
    waitForDrain(maxQueuedBytes, waitSignal) {
      if (failure) return Promise.reject(failure);
      if (disposed || signal.aborted || waitSignal?.aborted) {
        return Promise.reject(new DOMException("Preview was closed", "AbortError"));
      }
      const isUnderLimit = () => getQueuedBytes() <= maxQueuedBytes;
      if (isUnderLimit()) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          drainWaiters.delete(check);
          signal.removeEventListener("abort", onAbort);
          waitSignal?.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          cleanup();
          reject(new DOMException("Preview was closed", "AbortError"));
        };
        const check = () => {
          if (failure) {
            cleanup();
            reject(failure);
          } else if (disposed || signal.aborted || waitSignal?.aborted) {
            cleanup();
            reject(new DOMException("Preview was closed", "AbortError"));
          } else if (isUnderLimit()) {
            cleanup();
            resolve();
          }
        };
        drainWaiters.add(check);
        signal.addEventListener("abort", onAbort, { once: true });
        waitSignal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    get failed() {
      return failure;
    },
    get ready() {
      return configured;
    },
  };
}
