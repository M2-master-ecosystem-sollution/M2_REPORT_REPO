import { AlertTriangle, Home, RefreshCw } from 'lucide-react';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { isChunkLoadError } from '../lib/modulePrefetch.ts';

interface ModuleErrorBoundaryProps {
  readonly children: ReactNode;
  readonly resetKey: string;
  readonly onReturnHome?: () => void;
}

interface ModuleErrorBoundaryState {
  readonly hasError: boolean;
  readonly error: Error | null;
}

export class ModuleErrorBoundary extends Component<
  ModuleErrorBoundaryProps,
  ModuleErrorBoundaryState
> {
  state: ModuleErrorBoundaryState = {
    hasError: false,
    error: null,
  };

  static getDerivedStateFromError(error: Error): ModuleErrorBoundaryState {
    return {
      hasError: true,
      error,
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[M2 ModuleErrorBoundary]', error, info.componentStack);
  }

  componentDidUpdate(prevProps: ModuleErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, error: null });
    }
  }

  private handleRetry = (): void => {
    this.setState({ hasError: false, error: null });
  };

  private handleReloadApp = (): void => {
    try {
      window.sessionStorage.removeItem('m2_chunk_reload_attempted');
    } catch {
      // Ignore storage errors
    }
    window.location.reload();
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const isStaleChunk = isChunkLoadError(this.state.error);

    return (
      <div
        role="alert"
        className="m2-blue-card bg-white border-[1.5px] rounded-2xl p-6 sm:p-8 max-w-xl mx-auto my-6 space-y-4 text-center"
      >
        <div className="w-12 h-12 rounded-2xl bg-amber-50 border border-amber-200 text-amber-700 flex items-center justify-center mx-auto">
          <AlertTriangle className="w-6 h-6" aria-hidden="true" />
        </div>
        <div className="space-y-1.5">
          <h2 className="text-base sm:text-lg font-bold text-slate-900">
            {isStaleChunk
              ? 'Module update detected'
              : 'Unable to open this module'}
          </h2>
          <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
            {isStaleChunk
              ? 'A newer version of this module is available. Reload the app to open it cleanly.'
              : this.state.error?.message ||
                'Something went wrong while opening this module. Try again or return to the dashboard.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
          <button
            type="button"
            onClick={this.handleRetry}
            className="min-h-[40px] px-4 py-2 text-xs sm:text-sm font-semibold rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className="w-4 h-4" aria-hidden="true" />
            <span>Try Again</span>
          </button>
          <button
            type="button"
            onClick={this.handleReloadApp}
            className="min-h-[40px] px-4 py-2 text-xs sm:text-sm font-semibold rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className="w-4 h-4" aria-hidden="true" />
            <span>Reload App</span>
          </button>
          {this.props.onReturnHome ? (
            <button
              type="button"
              onClick={() => {
                this.setState({ hasError: false, error: null });
                this.props.onReturnHome?.();
              }}
              className="min-h-[40px] px-4 py-2 text-xs sm:text-sm font-semibold rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Home className="w-4 h-4" aria-hidden="true" />
              <span>Overview</span>
            </button>
          ) : null}
        </div>
      </div>
    );
  }
}
