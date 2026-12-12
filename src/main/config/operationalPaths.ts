import os from 'os'
import path from 'path'

/**
 * Returns true when running inside Vitest or when `WIFRAN_ISOLATED_TEST_ROOT` is set.
 */
export function isIsolatedTestExecution(): boolean {
  return Boolean(
    (process.env.WIFRAN_ISOLATED_TEST_ROOT || '').trim() ||
      process.env.VITEST === 'true' ||
      Boolean(process.env.VITEST_WORKER_ID)
  )
}

/**
 * Resolves the operational workspace directory (`Extracts` or `Extracts/batches`).
 * Prevents Vitest suites and explicitly isolated benchmark/UI verification runs
 * (`WIFRAN_ISOLATED_TEST_ROOT`) from writing into live `Extracts/` directories,
 * spending indexes, history indexes, or active session files.
 */
export function resolveOperationalRootDir(kind: 'extracts' | 'batches'): string {
  const isolatedRoot = (process.env.WIFRAN_ISOLATED_TEST_ROOT || '').trim()
  if (isolatedRoot) {
    return kind === 'batches' ? path.join(isolatedRoot, 'batches') : path.join(isolatedRoot, 'extracts')
  }

  if (process.env.WIFRAN_OFFLINE_UAT === '1' || process.env.WIFRAN_DEV_UAT_HARNESS === '1') {
    return path.join(process.cwd(), kind === 'batches' ? 'workspaces_uat/batches' : 'workspaces_uat')
  }

  if (process.env.VITEST === 'true' || Boolean(process.env.VITEST_WORKER_ID)) {
    const vitestRoot = path.join(os.tmpdir(), `wifran-vitest-${process.pid}`)
    return kind === 'batches' ? path.join(vitestRoot, 'batches') : path.join(vitestRoot, 'extracts')
  }

  return path.join(process.cwd(), kind === 'batches' ? 'Extracts/batches' : 'Extracts')
}

/**
 * Fails closed when test/isolated execution attempts to write into the live `Extracts/` tree
 * (including via custom `batchesBaseDir`, `explicitLedgerPath`, or `workspacePath` overrides).
 * Reading/copying historical files from `Extracts/` into temp directories remains permitted.
 */
export function assertSafeOperationalWritePath(targetPath: string, contextLabel = 'write'): void {
  if (!targetPath || !isIsolatedTestExecution()) return
  const liveExtractsRoot = path.resolve(process.cwd(), 'Extracts')
  const resolvedTarget = path.resolve(targetPath)
  const isolatedRoot = (process.env.WIFRAN_ISOLATED_TEST_ROOT || '').trim()
  if (isolatedRoot) {
    const resolvedIso = path.resolve(isolatedRoot)
    if (resolvedTarget === resolvedIso || resolvedTarget.startsWith(resolvedIso + path.sep)) {
      return
    }
  }
  const resolvedTmp = path.resolve(os.tmpdir())
  if (resolvedTarget === resolvedTmp || resolvedTarget.startsWith(resolvedTmp + path.sep)) {
    return
  }
  if (
    resolvedTarget === liveExtractsRoot ||
    resolvedTarget.startsWith(liveExtractsRoot + path.sep)
  ) {
    throw new Error(
      `UNSAFE_TEST_WRITE_TO_LIVE_EXTRACTS: Refusing ${contextLabel} to live operational directory "${targetPath}" during isolated/test execution.`
    )
  }
}
