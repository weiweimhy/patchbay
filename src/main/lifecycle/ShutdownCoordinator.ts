export interface QuitEventLike {
  preventDefault(): void
}

export interface ShutdownCoordinatorOptions {
  shutdownAsync: () => Promise<void>
  forceCleanupSync: () => void
  quitApp: () => void
  exitProcess: (code: number) => void
  timeoutMs?: number
}

/**
 * Coordinates Electron before-quit / will-quit and POSIX/Windows termination signals
 * so child CLI processes and ConPTY trees are always cleaned up without hanging quit.
 */
export class ShutdownCoordinator {
  private readonly timeoutMs: number
  private shutdownPromise: Promise<void> | null = null
  private completed = false
  private forcedSync = false
  private signalTriggered = false

  constructor(private readonly options: ShutdownCoordinatorOptions) {
    this.timeoutMs = options.timeoutMs ?? 5000
  }

  isShuttingDown(): boolean {
    return this.shutdownPromise !== null
  }

  isCompleted(): boolean {
    return this.completed
  }

  handleBeforeQuit(event: QuitEventLike): void {
    if (this.completed) return
    event.preventDefault()
    if (this.shutdownPromise) return

    void this.runShutdownWithTimeout().finally(() => {
      if (this.signalTriggered) {
        this.options.exitProcess(0)
        return
      }
      this.options.quitApp()
    })
  }

  handleWillQuit(event?: QuitEventLike): void {
    if (this.completed) return
    if (this.shutdownPromise) {
      event?.preventDefault()
      return
    }
    this.runForceCleanupSyncOnce()
  }

  handleSignal(): void {
    if (this.completed) {
      this.options.exitProcess(0)
      return
    }
    if (this.signalTriggered) {
      // Second signal forces immediate synchronous tree kill and exit
      this.runForceCleanupSyncOnce()
      this.options.exitProcess(0)
      return
    }
    this.signalTriggered = true
    void this.runShutdownWithTimeout().finally(() => {
      this.options.exitProcess(0)
    })
  }

  handleProcessExit(): void {
    if (this.completed) return
    this.runForceCleanupSyncOnce()
  }

  private runShutdownWithTimeout(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise

    let timer: NodeJS.Timeout | undefined
    let rawWork: Promise<void>
    try {
      rawWork = Promise.resolve(this.options.shutdownAsync())
    } catch (err) {
      rawWork = Promise.reject(err)
    }
    const asyncWork = rawWork.catch(() => {
      this.runForceCleanupSyncOnce()
    })

    const timeoutGuard = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.runForceCleanupSyncOnce()
        resolve()
      }, this.timeoutMs)
      timer.unref?.()
    })

    this.shutdownPromise = Promise.race([asyncWork, timeoutGuard]).finally(() => {
      if (timer) clearTimeout(timer)
      this.completed = true
    })

    return this.shutdownPromise
  }

  private runForceCleanupSyncOnce(): void {
    if (this.forcedSync) return
    this.forcedSync = true
    try {
      this.options.forceCleanupSync()
    } catch {
      // Never throw during process teardown
    }
    this.completed = true
  }
}
