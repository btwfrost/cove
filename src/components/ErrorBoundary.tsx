import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { Logo } from './ui';

type Props = { children: ReactNode; compact?: boolean };
type State = { error: Error | null };

/**
 * Catches render errors so one broken view never leaves a blank page.
 * `compact` keeps the app shell alive and only replaces the failing panel.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[cove] render error:', error, info.componentStack);
  }

  private reset = () => this.setState({ error: null });

  render() {
    if (!this.state.error) return this.props.children;

    if (this.props.compact) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-rose-500/15 text-rose-300">
            <AlertTriangle size={22} />
          </div>
          <h2 className="font-display text-lg font-semibold text-white">This view stopped</h2>
          <p className="max-w-sm text-sm text-slate-400">
            The rest of Cove still works. Try this view again, or pick another channel.
          </p>
          <button
            type="button"
            onClick={this.reset}
            className="inline-flex items-center gap-2 rounded-xl bg-ink-650 px-3.5 py-2 text-sm font-semibold text-slate-100 hover:bg-ink-600"
          >
            <RotateCcw size={15} /> Try again
          </button>
        </div>
      );
    }

    return (
      <div className="flex min-h-[100dvh] w-full flex-col items-center justify-center gap-5 bg-ink-900 px-6 text-center">
        <Logo size={56} />
        <div>
          <h1 className="font-display text-2xl font-semibold text-white">Something broke</h1>
          <p className="mt-2 max-w-md text-sm leading-relaxed text-slate-400">
            Cove hit an unexpected error. Your messages are safe. Reload the page to continue.
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="inline-flex items-center gap-2 rounded-[3px] bg-tide-400 px-4 py-2.5 text-sm font-semibold text-white hover:bg-tide-500"
          >
            <RotateCcw size={16} /> Reload Cove
          </button>
          <button
            type="button"
            onClick={this.reset}
            className="rounded-xl px-4 py-2.5 text-sm font-semibold text-slate-300 hover:bg-ink-700 hover:text-white"
          >
            Try without reloading
          </button>
        </div>
        <p className="max-w-sm break-words font-mono text-[11px] leading-relaxed text-slate-600">
          {this.state.error.name}: {this.state.error.message}
        </p>
      </div>
    );
  }
}
