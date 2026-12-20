import { Component, type ReactNode } from "react";
import { Button } from "./components/ui/button";

export { claimChunkReload, installChunkReloadGuard, type ReloadStorage } from "./chunk-reload";

interface RenderErrorBoundaryProps {
  children: ReactNode;
  resetKey?: string | undefined;
}

interface RenderErrorBoundaryState {
  hasError: boolean;
  resetKey: string | undefined;
}

function RecoveryPanel({ onRetry }: { onRetry?: (() => void) | undefined }) {
  return (
    <section className="empty-state" role="alert">
      <h2>Something went wrong</h2>
      <p className="muted">
        This view hit an unexpected rendering error. Monitoring continues running in the background.
      </p>
      <div className="dialog-actions">
        {onRetry && (
          <Button variant="outline" onClick={onRetry}>
            Try again
          </Button>
        )}
        <Button variant="default" onClick={() => window.location.reload()}>
          Reload
        </Button>
      </div>
    </section>
  );
}

export class RenderErrorBoundary extends Component<
  RenderErrorBoundaryProps,
  RenderErrorBoundaryState
> {
  override state: RenderErrorBoundaryState = { hasError: false, resetKey: undefined };

  static getDerivedStateFromError(): Partial<RenderErrorBoundaryState> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    props: RenderErrorBoundaryProps,
    state: RenderErrorBoundaryState,
  ): Partial<RenderErrorBoundaryState> | null {
    if (props.resetKey !== state.resetKey) {
      return { hasError: false, resetKey: props.resetKey };
    }
    return null;
  }

  override render() {
    if (this.state.hasError) {
      return <RecoveryPanel onRetry={() => this.setState({ hasError: false })} />;
    }
    return this.props.children;
  }
}

export function RootRouteErrorView({ reset }: { reset?: (() => void) | undefined }) {
  return (
    <main id="content" tabIndex={-1} className="content">
      <div className="page">
        <RecoveryPanel onRetry={reset} />
      </div>
    </main>
  );
}
