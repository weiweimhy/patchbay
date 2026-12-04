import type { VcsBlameLine, VcsCommit, VcsFileDiff, VcsFileStatus, VcsKind } from '@shared/types'

export interface IVcsProvider {
  readonly kind: VcsKind
  getStatus(repoPath: string): Promise<VcsFileStatus[]>
  getFileBaseContent(repoPath: string, relPath: string, rev?: string): Promise<Buffer | null>
  getLog(
    repoPath: string,
    opts: { limit: number; filePath?: string; offset?: number }
  ): Promise<VcsCommit[]>
  getCommitDiff(repoPath: string, rev: string): Promise<VcsFileDiff[]>
  getBlame(repoPath: string, relPath: string): Promise<VcsBlameLine[]>
  revertFile(repoPath: string, relPath: string): Promise<void>
  commit(repoPath: string, files: string[], message: string): Promise<string>
}
