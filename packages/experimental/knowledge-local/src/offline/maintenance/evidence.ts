/** Authorized local readers for immutable maintenance evidence snapshots. */

import { execFileSync } from 'node:child_process'
import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { KnowledgeEvidenceReader } from './preflight.ts'

function readGitEvidence(workspace: string, revision: string, locator: string): Uint8Array {
  return execFileSync(
    'git',
    ['show', '--no-ext-diff', '--no-textconv', `${revision}:${locator}`],
    { cwd: workspace, encoding: 'buffer', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  )
}

async function resolveWorkspaceFile(workspace: string, locator: string): Promise<string> {
  if (isAbsolute(locator)) throw new TypeError('evidence locator must be relative to the knowledge workspace')
  const workspaceRoot = await realpath(workspace)
  const target = await realpath(resolve(workspaceRoot, locator))
  const pathFromWorkspace = relative(workspaceRoot, target)
  if (pathFromWorkspace === '..' || pathFromWorkspace.startsWith(`..${sep}`) || isAbsolute(pathFromWorkspace)) {
    throw new TypeError('evidence locator must stay within the knowledge workspace')
  }
  return target
}

/** Create a reader for repository revisions and workspace-local immutable snapshots. */
export function createWorkspaceEvidenceReader(workspace: string): KnowledgeEvidenceReader {
  return async (evidence) => {
    if (evidence.kind === 'repository-file') {
      if (evidence.revision === undefined) throw new TypeError('repository-file evidence requires a revision')
      return readGitEvidence(workspace, evidence.revision, evidence.locator)
    }
    return readFile(await resolveWorkspaceFile(workspace, evidence.locator))
  }
}
