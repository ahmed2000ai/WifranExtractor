/**
 * @vitest-environment jsdom
 */
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MultiPdfSelector, evaluateSelectedFilePages } from '../MultiPdfSelector';
import type { SelectedPdfFile } from '../../../../../shared/types/importForm';

describe('WIFRAN — PDF Import Defaults & Responsiveness Verification', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  describe('1. Default Page Selection (All Pages by Default, Specific Pages Manual Override)', () => {
    it('defaults new PDF to All Pages with full page range and zero errors', () => {
      const freshFile: SelectedPdfFile = {
        path: '/mock/prime.pdf',
        name: 'prime.pdf',
        sizeBytes: 13545193,
        extension: '.pdf',
        pageCount: 4
      };

      const evalRes = evaluateSelectedFilePages(freshFile, 'hybrid_v3');
      expect(evalRes.mode).toBe('all');
      expect(evalRes.selectedPages).toEqual([1, 2, 3, 4]);
      expect(evalRes.error).toBeNull();
    });

    it('allows Specific Pages as a manual override when selected', () => {
      const manualFile: SelectedPdfFile = {
        path: '/mock/kabayan.pdf',
        name: 'kabayan.pdf',
        sizeBytes: 57714519,
        extension: '.pdf',
        pageCount: 24,
        pageSelectionMode: 'specific',
        pageSelectionInput: '1, 4, 11'
      };

      const evalRes = evaluateSelectedFilePages(manualFile, 'hybrid_v3');
      expect(evalRes.mode).toBe('specific');
      expect(evalRes.selectedPages).toEqual([1, 4, 11]);
      expect(evalRes.error).toBeNull();
    });

    it('preserves existing saved selections when reopening an existing batch', () => {
      // Existing batch files loaded from disk with saved specific page selection
      const savedBatchFile: SelectedPdfFile = {
        path: 'Leaflets/kabayan-hypermarket-647804134-jeddah.pdf',
        name: 'kabayan-hypermarket-647804134-jeddah.pdf',
        sizeBytes: 57714519,
        extension: '.pdf',
        pageCount: 24,
        pageSelectionMode: 'specific',
        pageSelectionInput: '1, 4, 11',
        selectedPages: [1, 4, 11]
      };

      const evalRes = evaluateSelectedFilePages(savedBatchFile, 'hybrid_v3');
      // Must NOT be overwritten to 'all'
      expect(evalRes.mode).toBe('specific');
      expect(evalRes.selectedPages).toEqual([1, 4, 11]);
      expect(evalRes.error).toBeNull();
    });

    it('renders All Pages as default in UI and displays selected page count and payable-page estimate', async () => {
      const mockFiles: SelectedPdfFile[] = [
        {
          path: '/mock/file1.pdf',
          name: 'file1.pdf',
          sizeBytes: 1000000,
          extension: '.pdf',
          pageCount: 4,
          contentFingerprint: 'mock_fp_1',
          pageSelectionMode: 'all',
          selectedPages: [1, 2, 3, 4]
        },
        {
          path: '/mock/file2.pdf',
          name: 'file2.pdf',
          sizeBytes: 2000000,
          extension: '.pdf',
          pageCount: 10,
          contentFingerprint: 'mock_fp_2',
          pageSelectionMode: 'all',
          selectedPages: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
        }
      ];

      (window as any).wifranExtractor = {
        batch: {
          inspectDuplicates: vi.fn().mockResolvedValue({
            totalSelectedFiles: 2,
            totalSelectedPages: 14,
            totalReusablePages: 4,
            totalPayablePages: 10,
            hasDuplicatesOrOverlaps: true,
            summaryMessage: '4 of 14 pages reusable',
            perFile: []
          })
        },
        files: {
          selectMultiplePdfs: vi.fn().mockResolvedValue([])
        }
      };

      render(
        <MultiPdfSelector
          selectedFiles={mockFiles}
          onFilesChange={vi.fn()}
          onStartExtraction={vi.fn()}
          isExtracting={false}
          extractionPipelineMode="hybrid_v3"
        />
      );

      // Verify payable pages estimate is displayed once duplicate inspection resolves
      await waitFor(() => {
        expect(screen.getAllByText('10').length).toBeGreaterThanOrEqual(1); // 14 - 4 = 10
        expect(screen.getByText(/\(4 reusable via cache\)/i)).toBeInTheDocument();
      });

      // Verify selected page count is displayed
      expect(screen.getAllByText(/14/).length).toBeGreaterThanOrEqual(1);

      // Verify dropdown has "All Pages" as first option
      const selectElements = screen.getAllByRole('combobox', { name: /Page selection mode/i });
      expect(selectElements).toHaveLength(2);
      expect((selectElements[0] as HTMLSelectElement).value).toBe('all');
      expect((selectElements[1] as HTMLSelectElement).value).toBe('all');
    });
  });

  describe('2. Performance & Responsiveness Optimizations', () => {
    it('handleSelectFiles sets isInspectingFiles state during file dialog resolution', async () => {
      let resolveSelection: (files: SelectedPdfFile[]) => void;
      const selectionPromise = new Promise<SelectedPdfFile[]>((res) => {
        resolveSelection = res;
      });

      (window as any).wifranExtractor = {
        batch: {
          inspectDuplicates: vi.fn().mockResolvedValue(null)
        },
        files: {
          selectMultiplePdfs: vi.fn().mockReturnValue(selectionPromise)
        }
      };

      const onFilesChange = vi.fn();
      render(
        <MultiPdfSelector
          selectedFiles={[]}
          onFilesChange={onFilesChange}
          onStartExtraction={vi.fn()}
          isExtracting={false}
          extractionPipelineMode="hybrid_v3"
        />
      );

      const addBtn = screen.getByRole('button', { name: /Add PDF Leaflets/i });
      fireEvent.click(addBtn);

      // UI must show inspecting indicator while waiting
      expect(screen.getByText(/Inspecting PDF\(s\)\.\.\./i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Inspecting PDF\(s\)\.\.\./i })).toBeDisabled();

      // Resolve selection with a new file
      resolveSelection!([
        {
          path: '/mock/new.pdf',
          name: 'new.pdf',
          sizeBytes: 500000,
          extension: '.pdf',
          pageCount: 3,
          contentFingerprint: 'mock_fingerprint_123'
        }
      ]);

      await waitFor(() => {
        expect(onFilesChange).toHaveBeenCalledWith([
          expect.objectContaining({
            name: 'new.pdf',
            pageSelectionMode: 'all',
            selectedPages: [1, 2, 3]
          })
        ]);
      });
    });
  });
});
