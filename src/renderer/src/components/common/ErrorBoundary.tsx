import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  fallbackTitle?: string;
  onReset?: () => void;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
  copied: boolean;
}

const SENSITIVE_REGEX = /(key|secret|token|auth|password|credential|bearer)=?[^\s&"']*/gi;

function sanitizeErrorMessage(msg: string): string {
  if (!msg) return 'Unknown error';
  return msg.replace(SENSITIVE_REGEX, '[REDACTED_CREDENTIAL]');
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
    errorInfo: null,
    copied: false
  };

  public static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    this.setState({ errorInfo });
    // Safe console error reporting with sanitized message
    console.error(
      '[ErrorBoundary] Uncaught React rendering error:',
      sanitizeErrorMessage(error.message),
      errorInfo.componentStack
    );
  }

  private handleReload = (): void => {
    window.location.reload();
  };

  private handleReset = (): void => {
    try {
      // Clear active workflow session if corrupted
      void window.wifranExtractor?.batch?.setActiveSession?.({
        schemaVersion: 'wifran.workflow.session/1.0',
        activeBatchId: null,
        activeStep: 1,
        selectedLeafletIds: [],
        updatedAt: new Date().toISOString()
      });
    } catch {
      // Non-fatal session reset
    }
    this.setState({ hasError: false, error: null, errorInfo: null });
    if (this.props.onReset) {
      this.props.onReset();
    } else {
      window.location.reload();
    }
  };

  private handleCopyDiagnostic = async (): Promise<void> => {
    const { error, errorInfo } = this.state;
    const report = {
      timestamp: new Date().toISOString(),
      url: window.location.href,
      errorName: error?.name || 'Error',
      errorMessage: sanitizeErrorMessage(error?.message || 'Unknown error'),
      stack: error?.stack ? sanitizeErrorMessage(error.stack) : null,
      componentStack: errorInfo?.componentStack || null
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      this.setState({ copied: true });
      setTimeout(() => this.setState({ copied: false }), 2000);
    } catch {
      // Clipboard fallback
    }
  };

  public render(): ReactNode {
    if (this.state.hasError) {
      const sanitizedMsg = sanitizeErrorMessage(this.state.error?.message || 'An unexpected rendering error occurred.');
      const sanitizedStack = this.state.error?.stack ? sanitizeErrorMessage(this.state.error.stack) : null;
      const componentStack = this.state.errorInfo?.componentStack || null;

      return (
        <div
          data-testid="error-boundary-fallback"
          className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-6 font-sans select-text"
        >
          <div className="max-w-2xl w-full bg-slate-900 border border-slate-800 rounded-2xl p-8 shadow-2xl space-y-6">
            <div className="flex items-center gap-4 border-b border-slate-800 pb-5">
              <span className="text-4xl">🛡️</span>
              <div>
                <h2 className="text-xl font-bold text-white">
                  {this.props.fallbackTitle || 'Application Rendering Recovered'}
                </h2>
                <p className="text-xs text-slate-400 mt-1">
                  The application caught an unexpected interface exception and prevented a white screen.
                </p>
              </div>
            </div>

            <div className="bg-rose-950/40 border border-rose-800/60 rounded-xl p-4 text-xs text-rose-200 font-mono break-words leading-relaxed">
              <div className="font-bold text-rose-400 mb-1">Error Message:</div>
              {sanitizedMsg}
            </div>

            {(sanitizedStack || componentStack) && (
              <details className="text-xs text-slate-400 bg-slate-950/60 border border-slate-800/80 rounded-xl p-4">
                <summary className="cursor-pointer font-semibold text-slate-300 hover:text-white transition-colors">
                  View Technical Diagnostic Stack
                </summary>
                <div className="mt-3 space-y-3 font-mono text-[11px] overflow-x-auto max-h-60 leading-normal">
                  {sanitizedStack && (
                    <div>
                      <div className="text-slate-500 font-semibold mb-1">Stack Trace:</div>
                      <pre className="whitespace-pre-wrap text-slate-300">{sanitizedStack}</pre>
                    </div>
                  )}
                  {componentStack && (
                    <div>
                      <div className="text-slate-500 font-semibold mb-1">Component Hierarchy:</div>
                      <pre className="whitespace-pre-wrap text-slate-400">{componentStack}</pre>
                    </div>
                  )}
                </div>
              </details>
            )}

            <div className="flex items-center justify-between gap-3 pt-2">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={this.handleReload}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-semibold rounded-lg text-xs transition-colors shadow-md flex items-center gap-1.5"
                >
                  <span>🔄</span> Reload View
                </button>
                <button
                  type="button"
                  onClick={this.handleReset}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold rounded-lg text-xs transition-colors border border-slate-700"
                >
                  ← Back to Batch Setup
                </button>
              </div>

              <button
                type="button"
                onClick={this.handleCopyDiagnostic}
                className="px-3 py-2 bg-slate-800/60 hover:bg-slate-800 text-slate-300 hover:text-white text-xs rounded-lg transition-colors border border-slate-700/60"
              >
                {this.state.copied ? '✓ Copied Report' : '📋 Copy Diagnostic'}
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
