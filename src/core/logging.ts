export interface Logger {
  // Host adapters isolate failures at each sink.
  debug(message: string): void;
  diagnostic(message: string): void;
}

/** Sends the same diagnostic to both sinks. */
export function reportDiagnostic(logger: Logger, message: string): void {
  logger.debug(message);
  logger.diagnostic(message);
}

/** Preserves native stacks and bounded cause chains without inspecting DOM owners. */
export function reportDiagnosticError(logger: Logger, label: string, error: unknown): void {
  reportDiagnostic(logger, `${label}: ${formatDiagnosticError(error)}`);
}

export function formatDiagnosticError(error: unknown): string {
  const lines: string[] = [];
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 8; depth += 1) {
    if (seen.has(error)) {
      lines.push('[cyclic error cause]');
      return lines.join('\n');
    }
    seen.add(error);
    let summary: string;
    try {
      summary = String(error);
    } catch {
      summary = '[unprintable error]';
    }
    lines.push(depth ? `Caused by: ${summary}` : summary);
    if ((typeof error !== 'object' || error === null) && typeof error !== 'function')
      return lines.join('\n');
    try {
      const stack: unknown = Reflect.get(error, 'stack');
      if (typeof stack === 'string' && stack) lines.push(stack);
    } catch {
      lines.push('[stack unavailable]');
    }
    try {
      const cause: unknown = Reflect.get(error, 'cause');
      if (cause === undefined) return lines.join('\n');
      error = cause;
    } catch {
      lines.push('[cause unavailable]');
      return lines.join('\n');
    }
  }
  lines.push('[error cause limit reached]');
  return lines.join('\n');
}
