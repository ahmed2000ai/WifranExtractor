import { stat, readFile } from 'fs/promises';
import fs from 'fs';
import { extname, basename, join } from 'path';
import { Worker } from 'worker_threads';
import { app } from 'electron';
import crypto from 'crypto';
import { PDFDocument } from 'pdf-lib';
import { error as logError } from '../logging/logger';
import type { LeafletFilenameMetadataResult } from '../../shared/utils/leafletFilenameParser';
import { parseLeafletFilename } from '../../shared/utils/leafletFilenameParser';
import { loadSupermarketCodeMap, loadOfferLocationCodeMap } from '../reference/offerReferenceCodeLoader';
import type { PdfAsyncInspectionResult } from '../../shared/types/importForm';
export type { PdfAsyncInspectionResult };

interface WorkerInspectionPayload {
  ok: boolean;
  filePath?: string;
  pageCount?: number;
  contentFingerprint?: string;
  sizeBytes?: number;
  mtimeMs?: number;
  error?: {
    code: string;
    message: string;
  };
}

const WORKER_INSPECTION_SCRIPT = `
const { parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const crypto = require('crypto');
const { PDFDocument } = require('pdf-lib');

(async () => {
  try {
    const filePath = workerData.filePath;
    if (!fs.existsSync(filePath)) {
      parentPort.postMessage({
        ok: false,
        error: { code: 'PDF_FILE_NOT_FOUND', message: 'The selected PDF file could not be found.' }
      });
      return;
    }
    const stat = fs.statSync(filePath);
    if (stat.size === 0) {
      parentPort.postMessage({
        ok: false,
        error: { code: 'PDF_FILE_EMPTY', message: 'The selected PDF file is empty.' }
      });
      return;
    }
    const buf = fs.readFileSync(filePath);
    const contentFingerprint = crypto.createHash('sha256').update(buf).digest('hex');

    let pdfDoc;
    try {
      pdfDoc = await PDFDocument.load(buf, { ignoreEncryption: true });
    } catch (e) {
      if (e && e.message && e.message.toLowerCase().includes('encrypted')) {
        parentPort.postMessage({
          ok: false,
          error: { code: 'PDF_PASSWORD_PROTECTED', message: 'The PDF is encrypted or password-protected.' },
          contentFingerprint,
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs
        });
        return;
      }
      throw e;
    }

    if (pdfDoc.isEncrypted) {
      parentPort.postMessage({
        ok: false,
        error: { code: 'PDF_PASSWORD_PROTECTED', message: 'The PDF is encrypted and requires a password.' },
        contentFingerprint,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs
      });
      return;
    }

    const pageCount = pdfDoc.getPageCount();
    if (pageCount === 0) {
      parentPort.postMessage({
        ok: false,
        error: { code: 'PDF_PAGE_COUNT_ZERO', message: 'The PDF has zero pages.' },
        contentFingerprint,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs
      });
      return;
    }
    if (pageCount > 500) {
      parentPort.postMessage({
        ok: false,
        error: { code: 'PDF_TOO_LARGE', message: 'The PDF has too many pages (' + pageCount + ').' },
        contentFingerprint,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs
      });
      return;
    }

    parentPort.postMessage({
      ok: true,
      filePath,
      pageCount,
      contentFingerprint,
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs
    });
  } catch (err) {
    parentPort.postMessage({
      ok: false,
      error: { code: 'PDF_READ_ERROR', message: 'Failed to inspect PDF: ' + (err ? err.message : String(err)) }
    });
  }
})();
`;

export class PdfAsyncInspectionService {
  private static instance: PdfAsyncInspectionService | null = null;
  private readonly inspectionCache = new Map<
    string,
    { mtimeMs: number; sizeBytes: number; result: PdfAsyncInspectionResult }
  >();
  private codeMapsPromise: Promise<{ supermarketCodes: any; locationCodes: any }> | null = null;

  public static getInstance(): PdfAsyncInspectionService {
    if (!this.instance) {
      this.instance = new PdfAsyncInspectionService();
    }
    return this.instance;
  }

  private async getCodeMaps(): Promise<{ supermarketCodes: any; locationCodes: any }> {
    if (!this.codeMapsPromise) {
      this.codeMapsPromise = (async () => {
        try {
          const isPackaged = typeof app !== 'undefined' && app ? app.isPackaged : false;
          const projectRoot =
            isPackaged && typeof process.resourcesPath === 'string'
              ? join(process.resourcesPath, 'app.asar.unpacked')
              : process.cwd();

          const [supermarketCodes, locationCodes] = await Promise.all([
            loadSupermarketCodeMap(projectRoot).catch(() => ({})),
            loadOfferLocationCodeMap(projectRoot).catch(() => ({}))
          ]);
          return { supermarketCodes, locationCodes };
        } catch {
          return { supermarketCodes: {}, locationCodes: {} };
        }
      })();
    }
    return this.codeMapsPromise;
  }

  public getCached(
    filePath: string,
    mtimeMs: number,
    sizeBytes: number
  ): PdfAsyncInspectionResult | null {
    const cached = this.inspectionCache.get(filePath);
    if (cached && cached.mtimeMs === mtimeMs && cached.sizeBytes === sizeBytes) {
      return cached.result;
    }
    return null;
  }

  private async executeWorkerInspection(filePath: string): Promise<WorkerInspectionPayload> {
    return new Promise((resolve) => {
      let settled = false;
      let worker: Worker | null = null;

      try {
        worker = new Worker(WORKER_INSPECTION_SCRIPT, {
          eval: true,
          workerData: { filePath }
        });

        worker.on('message', (message: WorkerInspectionPayload) => {
          if (!settled) {
            settled = true;
            resolve(message);
          }
        });

        worker.on('error', async (err: Error) => {
          if (!settled) {
            settled = true;
            logError(`Worker thread error for ${filePath}, running fallback: ${err.message}`);
            const fallbackRes = await this.executeInProcessFallback(filePath);
            resolve(fallbackRes);
          }
        });

        worker.on('exit', async (code: number) => {
          if (!settled) {
            settled = true;
            if (code !== 0) {
              logError(`Worker thread exited abnormally with code ${code} for ${filePath}`);
              const fallbackRes = await this.executeInProcessFallback(filePath);
              resolve(fallbackRes);
            }
          }
        });
      } catch (spawnErr: any) {
        logError(`Failed to spawn worker thread for ${filePath}, using in-process: ${spawnErr.message}`);
        this.executeInProcessFallback(filePath).then(resolve);
      }
    });
  }

  private async executeInProcessFallback(filePath: string): Promise<WorkerInspectionPayload> {
    try {
      const fileStats = await stat(filePath);
      if (fileStats.size === 0) {
        return { ok: false, error: { code: 'PDF_FILE_EMPTY', message: 'The selected PDF file is empty.' } };
      }
      const buf = await readFile(filePath);
      const contentFingerprint = crypto.createHash('sha256').update(buf).digest('hex');

      let pdfDoc: PDFDocument;
      try {
        pdfDoc = await PDFDocument.load(buf, { ignoreEncryption: true });
      } catch (e: any) {
        return {
          ok: false,
          error: {
            code: 'PDF_PASSWORD_PROTECTED',
            message: e?.message?.includes('encrypted')
              ? 'The PDF is encrypted or password-protected.'
              : `Corrupted PDF: ${e?.message}`
          },
          contentFingerprint,
          sizeBytes: fileStats.size,
          mtimeMs: fileStats.mtimeMs
        };
      }

      if (pdfDoc.isEncrypted) {
        return {
          ok: false,
          error: { code: 'PDF_PASSWORD_PROTECTED', message: 'The PDF is encrypted and requires a password.' },
          contentFingerprint,
          sizeBytes: fileStats.size,
          mtimeMs: fileStats.mtimeMs
        };
      }

      const pageCount = pdfDoc.getPageCount();
      if (pageCount === 0) {
        return {
          ok: false,
          error: { code: 'PDF_PAGE_COUNT_ZERO', message: 'The PDF has zero pages.' },
          contentFingerprint,
          sizeBytes: fileStats.size,
          mtimeMs: fileStats.mtimeMs
        };
      }
      if (pageCount > 500) {
        return {
          ok: false,
          error: { code: 'PDF_TOO_LARGE', message: `The PDF has too many pages (${pageCount}).` },
          contentFingerprint,
          sizeBytes: fileStats.size,
          mtimeMs: fileStats.mtimeMs
        };
      }

      return {
        ok: true,
        filePath,
        pageCount,
        contentFingerprint,
        sizeBytes: fileStats.size,
        mtimeMs: fileStats.mtimeMs
      };
    } catch (err: any) {
      return {
        ok: false,
        error: { code: 'PDF_READ_ERROR', message: `Failed to inspect PDF: ${err.message}` }
      };
    }
  }

  public async inspectPdf(filePath: string): Promise<PdfAsyncInspectionResult> {
    const extension = extname(filePath).toLowerCase();
    const baseFileName = basename(filePath);

    if (extension !== '.pdf') {
      return {
        ok: false,
        filePath,
        fileName: baseFileName,
        sizeBytes: 0,
        extension,
        status: 'validation_failed',
        statusMessage: 'Selected file is not a PDF.',
        error: { code: 'PDF_EXTENSION_INVALID', message: 'Selected file is not a PDF document.' }
      };
    }

    let fileStats: fs.Stats;
    try {
      fileStats = await stat(filePath);
    } catch (err: any) {
      return {
        ok: false,
        filePath,
        fileName: baseFileName,
        sizeBytes: 0,
        extension,
        status: 'validation_failed',
        statusMessage: 'File not found.',
        error: { code: 'PDF_FILE_NOT_FOUND', message: `File not found: ${err.message}` }
      };
    }

    const cached = this.getCached(filePath, fileStats.mtimeMs, fileStats.size);
    if (cached) {
      return cached;
    }

    const workerResult = await this.executeWorkerInspection(filePath);

    let parsedMetadata: LeafletFilenameMetadataResult | undefined;
    try {
      const { supermarketCodes, locationCodes } = await this.getCodeMaps();
      parsedMetadata = parseLeafletFilename({
        fileName: baseFileName,
        supermarketCodes,
        locationCodes
      });
    } catch {
      // Non-fatal filename metadata parse
    }

    if (!workerResult.ok) {
      const failResult: PdfAsyncInspectionResult = {
        ok: false,
        filePath,
        fileName: baseFileName,
        sizeBytes: workerResult.sizeBytes ?? fileStats.size,
        extension,
        status: 'validation_failed',
        statusMessage: workerResult.error?.message || 'Validation failed',
        error: workerResult.error,
        contentFingerprint: workerResult.contentFingerprint,
        mtimeMs: workerResult.mtimeMs ?? fileStats.mtimeMs,
        parsedMetadata
      };
      this.inspectionCache.set(filePath, {
        mtimeMs: fileStats.mtimeMs,
        sizeBytes: fileStats.size,
        result: failResult
      });
      return failResult;
    }

    const successResult: PdfAsyncInspectionResult = {
      ok: true,
      filePath,
      fileName: baseFileName,
      sizeBytes: workerResult.sizeBytes ?? fileStats.size,
      extension,
      status: 'checking_history',
      statusMessage: 'Checking previous extractions…',
      pageCount: workerResult.pageCount,
      contentFingerprint: workerResult.contentFingerprint,
      mtimeMs: workerResult.mtimeMs ?? fileStats.mtimeMs,
      parsedMetadata
    };

    this.inspectionCache.set(filePath, {
      mtimeMs: fileStats.mtimeMs,
      sizeBytes: fileStats.size,
      result: successResult
    });

    return successResult;
  }
}

export const sharedPdfAsyncInspectionService = PdfAsyncInspectionService.getInstance();
