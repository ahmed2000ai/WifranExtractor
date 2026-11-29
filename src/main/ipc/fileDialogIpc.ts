import { ipcMain, dialog } from 'electron'
import { stat } from 'fs/promises'
import { extname, basename } from 'path'
import { error as logError } from '../logging/logger'
import type { SelectedPdfFile } from '../../shared/types/importForm'
import { validatePdfFile } from '../pdf/pdfValidator'
import {
  sharedPdfAsyncInspectionService,
  type PdfAsyncInspectionResult
} from '../pdf/pdfAsyncInspectionService'

export async function inspectPdfFile(filePath: string): Promise<SelectedPdfFile> {
  const result = await sharedPdfAsyncInspectionService.inspectPdf(filePath)
  if (!result.ok) {
    throw new Error(result.error?.message || `Failed to inspect PDF file: ${filePath}`)
  }

  return {
    path: result.filePath,
    name: result.fileName,
    sizeBytes: result.sizeBytes,
    extension: result.extension,
    pageCount: result.pageCount,
    contentFingerprint: result.contentFingerprint,
    parsedMetadata: result.parsedMetadata,
    mtimeMs: result.mtimeMs,
    status: 'checking_history',
    statusMessage: 'Checking previous extractions…'
  }
}

export function registerFileDialogIpcHandlers(): void {
  ipcMain.handle('file:selectPdf', async (): Promise<SelectedPdfFile | null> => {
    try {
      const result = await dialog.showOpenDialog({
        title: 'Select PDF Leaflet',
        properties: ['openFile'],
        filters: [{ name: 'PDF Documents', extensions: ['pdf'] }]
      })

      if (result.canceled || result.filePaths.length === 0) {
        return null
      }

      return await inspectPdfFile(result.filePaths[0])
    } catch (err: any) {
      logError(`Error selecting PDF file: ${err.message}`)
      throw err
    }
  })

  // Phase A: Immediate UI Registration (< 2ms per file)
  // Reads basic filesystem stats and returns immediately to keep the UI fully responsive.
  ipcMain.handle('file:selectMultiplePdfs', async (): Promise<SelectedPdfFile[]> => {
    try {
      const result = await dialog.showOpenDialog({
        title: 'Select PDF Leaflets (Multi-Select Supported)',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'PDF Documents', extensions: ['pdf'] }]
      })

      if (result.canceled || result.filePaths.length === 0) {
        return []
      }

      const files: SelectedPdfFile[] = []
      for (const fp of result.filePaths) {
        try {
          const extension = extname(fp).toLowerCase()
          if (extension !== '.pdf') continue

          const fileStats = await stat(fp)
          const baseFileName = basename(fp)

          // Check if previously inspected and unchanged
          const cached = sharedPdfAsyncInspectionService.getCached(fp, fileStats.mtimeMs, fileStats.size)

          if (cached && cached.ok) {
            files.push({
              path: fp,
              name: baseFileName,
              sizeBytes: fileStats.size,
              extension,
              status: 'checking_history',
              statusMessage: 'Checking previous extractions…',
              pageCount: cached.pageCount,
              contentFingerprint: cached.contentFingerprint,
              mtimeMs: cached.mtimeMs,
              parsedMetadata: cached.parsedMetadata
            })
          } else {
            files.push({
              path: fp,
              name: baseFileName,
              sizeBytes: fileStats.size,
              extension,
              status: 'reading_pdf',
              statusMessage: 'Reading PDF…',
              mtimeMs: fileStats.mtimeMs
            })
          }
        } catch (fileErr: any) {
          logError(`Skipping unreadable PDF file ${fp}: ${fileErr.message}`)
        }
      }
      return files
    } catch (err: any) {
      logError(`Error selecting multiple PDF files: ${err.message}`)
      throw err
    }
  })

  // Phase B: Asynchronous Worker Inspection
  // Executes structural parsing, page count, and SHA-256 fingerprinting in a background thread.
  ipcMain.handle('file:inspectPdfAsync', async (_event, input: { filePath: string }): Promise<PdfAsyncInspectionResult> => {
    try {
      return await sharedPdfAsyncInspectionService.inspectPdf(input.filePath)
    } catch (err: any) {
      logError(`file:inspectPdfAsync error for ${input.filePath}: ${err.message}`)
      throw err
    }
  })

  ipcMain.handle('pdf:getPageCount', async (_event, filePath: string): Promise<number> => {
    try {
      const val = await validatePdfFile(filePath)
      return val.pageCount || 0
    } catch (err: any) {
      logError(`pdf:getPageCount error: ${err.message}`)
      return 0
    }
  })
}
