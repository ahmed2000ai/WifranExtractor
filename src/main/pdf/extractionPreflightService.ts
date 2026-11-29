import { stat } from 'fs/promises';
import { existsSync } from 'fs';
import { basename } from 'path';
import { sharedBatchOrchestrationService } from '../batch/batchOrchestrationService';
import { estimateBatchApiCost } from '../../shared/utils/geminiPricingAndCostEstimator';
import type {
  PreflightLeafletSummary,
  ExtractionPreflightResult,
  ExtractionPreflightInput
} from '../../shared/types/batchExtraction';
export type { ExtractionPreflightInput };

export class ExtractionPreflightService {
  private static instance: ExtractionPreflightService | null = null;

  public static getInstance(): ExtractionPreflightService {
    if (!this.instance) {
      this.instance = new ExtractionPreflightService();
    }
    return this.instance;
  }

  public async validatePreflight(input: ExtractionPreflightInput): Promise<ExtractionPreflightResult> {
    const preflightTimestamp = new Date().toISOString();
    const pipelineMode = input.extractionPipelineMode || 'hybrid_v3';
    const renderDpi = input.renderDpi || 400;
    const modelId = input.modelId || 'gemini-3.8-flash';
    const tier = input.tier || 'flex';
    const forceReextract = Boolean(input.forceReextract);

    if (!input.files || input.files.length === 0) {
      return {
        ok: false,
        canExecute: false,
        requiresOperatorReauthorization: false,
        error: { code: 'PREFLIGHT_NO_FILES', message: 'No PDF files provided for batch extraction.' },
        totalSelectedPages: 0,
        totalReusablePages: 0,
        totalPayablePages: 0,
        estimatedCostLowUsd: 0,
        estimatedCostHighUsd: 0,
        maxAuthorizedCapUsd: 0,
        approvedMaxBudgetUsd: 0,
        renderDpi,
        modelId,
        tier,
        leaflets: [],
        preflightTimestamp
      };
    }

    const preflightLeaflets: PreflightLeafletSummary[] = [];

    for (const f of input.files) {
      const fileName = f.name || basename(f.path);

      let fingerprint = f.contentFingerprint;
      let pageCount = f.pageCount;

      // Auto-inspect if missing fingerprint or pageCount but file exists
      if ((!fingerprint || !pageCount) && existsSync(f.path)) {
        try {
          const { sharedPdfAsyncInspectionService } = await import('./pdfAsyncInspectionService');
          const inspected = await sharedPdfAsyncInspectionService.inspectPdf(f.path);
          if (inspected.ok) {
            fingerprint = fingerprint || inspected.contentFingerprint;
            pageCount = pageCount || inspected.pageCount;
          }
        } catch {
          // Fall back to preflight validation failure below
        }
      }

      // 1. Confirm PDF validation and fingerprinting are complete
      if (!fingerprint || fingerprint.startsWith('unknown-')) {
        return {
          ok: false,
          canExecute: false,
          requiresOperatorReauthorization: false,
          error: {
            code: 'PREFLIGHT_INSPECTION_INCOMPLETE',
            message: `Background inspection incomplete for ${fileName}. Awaiting valid SHA-256 fingerprint.`
          },
          totalSelectedPages: 0,
          totalReusablePages: 0,
          totalPayablePages: 0,
          estimatedCostLowUsd: 0,
          estimatedCostHighUsd: 0,
          maxAuthorizedCapUsd: 0,
          approvedMaxBudgetUsd: 0,
          renderDpi,
          modelId,
          tier,
          leaflets: [],
          preflightTimestamp
        };
      }

      if (!pageCount || pageCount <= 0) {
        return {
          ok: false,
          canExecute: false,
          requiresOperatorReauthorization: false,
          error: {
            code: 'PREFLIGHT_PAGE_COUNT_MISSING',
            message: `Page count unavailable or invalid for ${fileName}.`
          },
          totalSelectedPages: 0,
          totalReusablePages: 0,
          totalPayablePages: 0,
          estimatedCostLowUsd: 0,
          estimatedCostHighUsd: 0,
          maxAuthorizedCapUsd: 0,
          approvedMaxBudgetUsd: 0,
          renderDpi,
          modelId,
          tier,
          leaflets: [],
          preflightTimestamp
        };
      }

      // 2. Verify source identity and file freshness on disk
      if (!existsSync(f.path)) {
        return {
          ok: false,
          canExecute: false,
          requiresOperatorReauthorization: false,
          error: {
            code: 'PREFLIGHT_FILE_NOT_FOUND',
            message: `Source PDF file ${fileName} not found on disk at ${f.path}.`
          },
          totalSelectedPages: 0,
          totalReusablePages: 0,
          totalPayablePages: 0,
          estimatedCostLowUsd: 0,
          estimatedCostHighUsd: 0,
          maxAuthorizedCapUsd: 0,
          approvedMaxBudgetUsd: 0,
          renderDpi,
          modelId,
          tier,
          leaflets: [],
          preflightTimestamp
        };
      }

      let currentStats;
      try {
        currentStats = await stat(f.path);
      } catch (stErr: any) {
        return {
          ok: false,
          canExecute: false,
          requiresOperatorReauthorization: false,
          error: {
            code: 'PREFLIGHT_STAT_ERROR',
            message: `Failed to verify file on disk: ${stErr.message}`
          },
          totalSelectedPages: 0,
          totalReusablePages: 0,
          totalPayablePages: 0,
          estimatedCostLowUsd: 0,
          estimatedCostHighUsd: 0,
          maxAuthorizedCapUsd: 0,
          approvedMaxBudgetUsd: 0,
          renderDpi,
          modelId,
          tier,
          leaflets: [],
          preflightTimestamp
        };
      }

      // Source freshness check: when inspected mtimeMs was provided, verify disk integrity
      if (
        typeof f.mtimeMs === 'number' &&
        f.mtimeMs > 0 &&
        (Math.abs(currentStats.mtimeMs - f.mtimeMs) > 1000 ||
          (typeof f.sizeBytes === 'number' && f.sizeBytes > 0 && currentStats.size !== f.sizeBytes))
      ) {
        return {
          ok: false,
          canExecute: false,
          requiresOperatorReauthorization: true,
          reauthorizationReason: `File ${fileName} was modified on disk since inspection.`,
          error: {
            code: 'PREFLIGHT_SOURCE_CHANGED',
            message: `File ${fileName} was modified on disk since inspection. Please re-import.`
          },
          totalSelectedPages: 0,
          totalReusablePages: 0,
          totalPayablePages: 0,
          estimatedCostLowUsd: 0,
          estimatedCostHighUsd: 0,
          maxAuthorizedCapUsd: 0,
          approvedMaxBudgetUsd: 0,
          renderDpi,
          modelId,
          tier,
          leaflets: [],
          preflightTimestamp
        };
      }

      // 3. Verify selected pages are valid
      const targetPages =
        Array.isArray(f.pagesToProcess) && f.pagesToProcess.length > 0
          ? Array.from(new Set(f.pagesToProcess)).sort((a, b) => a - b)
          : Array.from({ length: pageCount }, (_, idx) => idx + 1);

      if (targetPages.length === 0) {
        return {
          ok: false,
          canExecute: false,
          requiresOperatorReauthorization: false,
          error: {
            code: 'PREFLIGHT_NO_PAGES_SELECTED',
            message: `No pages selected to extract for ${fileName}.`
          },
          totalSelectedPages: 0,
          totalReusablePages: 0,
          totalPayablePages: 0,
          estimatedCostLowUsd: 0,
          estimatedCostHighUsd: 0,
          maxAuthorizedCapUsd: 0,
          approvedMaxBudgetUsd: 0,
          renderDpi,
          modelId,
          tier,
          leaflets: [],
          preflightTimestamp
        };
      }

      for (const p of targetPages) {
        if (!Number.isInteger(p) || p < 1 || p > pageCount) {
          return {
            ok: false,
            canExecute: false,
            requiresOperatorReauthorization: false,
            error: {
              code: 'PREFLIGHT_INVALID_PAGE_RANGE',
              message: `Page ${p} is outside valid range (1–${pageCount}) for ${fileName}.`
            },
            totalSelectedPages: 0,
            totalReusablePages: 0,
            totalPayablePages: 0,
            estimatedCostLowUsd: 0,
            estimatedCostHighUsd: 0,
            maxAuthorizedCapUsd: 0,
            approvedMaxBudgetUsd: 0,
            renderDpi,
            modelId,
            tier,
            leaflets: [],
            preflightTimestamp
          };
        }
      }

      preflightLeaflets.push({
        filePath: f.path,
        fileName,
        fileFingerprint: fingerprint,
        pageCount,
        pagesToProcess: targetPages,
        reusablePages: [],
        payablePages: [...targetPages],
        sourceVerified: true,
        mtimeMs: currentStats.mtimeMs,
        sizeBytes: currentStats.size
      });
    }

    // 4. Resolve duplicate/cache compatibility
    const dupInspection = sharedBatchOrchestrationService.inspectPreExtractionDuplicates({
      files: preflightLeaflets.map((l) => ({
        path: l.filePath,
        name: l.fileName,
        contentFingerprint: l.fileFingerprint,
        pageCount: l.pageCount,
        pagesToProcess: l.pagesToProcess
      })),
      extractionPipelineMode: pipelineMode,
      modelId,
      tier,
      renderDpi,
      forceReextract
    });

    let totalSelectedPages = 0;
    let totalReusablePages = 0;
    let totalPayablePages = 0;

    preflightLeaflets.forEach((l, idx) => {
      const match = dupInspection.perFile[idx];
      if (match) {
        l.reusablePages = [...match.reusablePages];
        l.payablePages = [...match.payablePages];
      }
      totalSelectedPages += l.pagesToProcess.length;
      totalReusablePages += l.reusablePages.length;
      totalPayablePages += l.payablePages.length;
    });

    // 5. Calculate final payable-page count and spending cap
    const costEstimate = estimateBatchApiCost({
      targetPageCount: totalPayablePages,
      extractionPipelineMode: pipelineMode,
      modelId,
      tier
    });

    const approvedMaxBudgetUsd =
      typeof input.approvedMaxBudgetUsd === 'number' &&
      Number.isFinite(input.approvedMaxBudgetUsd) &&
      input.approvedMaxBudgetUsd > 0
        ? Number(input.approvedMaxBudgetUsd.toFixed(4))
        : costEstimate.maxAuthorizedTotalCapUsd;

    // 6. Operator authorization check
    let requiresOperatorReauthorization = false;
    let reauthorizationReason: string | undefined;

    if (
      totalPayablePages > 0 &&
      typeof input.approvedMaxBudgetUsd === 'number' &&
      input.approvedMaxBudgetUsd < costEstimate.totalEstimatedLowUsd
    ) {
      requiresOperatorReauthorization = true;
      reauthorizationReason = `Approved spending cap ($${input.approvedMaxBudgetUsd.toFixed(4)}) is below minimum expected payable cost ($${costEstimate.totalEstimatedLowUsd.toFixed(4)}).`;
    }

    return {
      ok: true,
      canExecute: !requiresOperatorReauthorization,
      requiresOperatorReauthorization,
      reauthorizationReason,
      totalSelectedPages,
      totalReusablePages,
      totalPayablePages,
      estimatedCostLowUsd: costEstimate.totalEstimatedLowUsd,
      estimatedCostHighUsd: costEstimate.totalEstimatedHighUsd,
      maxAuthorizedCapUsd: costEstimate.maxAuthorizedTotalCapUsd,
      approvedMaxBudgetUsd,
      renderDpi,
      modelId,
      tier,
      leaflets: preflightLeaflets,
      preflightTimestamp
    };
  }
}

export const sharedExtractionPreflightService = ExtractionPreflightService.getInstance();
