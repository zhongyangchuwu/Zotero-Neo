import { formatDiagnosticError, type Logger } from '../core/logging';

export class ZoteroLogger implements Logger {
  readonly #prefix: string;
  readonly #fileName: string;
  #epoch = 0;
  #writeFailureReported = false;

  constructor(prefix = '[ZoteroNeo]', fileName = 'zotero-neo-startup.log') {
    this.#prefix = prefix;
    this.#fileName = fileName;
  }

  debug(message: string): void {
    try {
      Zotero.debug(`${this.#prefix} ${message}`);
    } catch {}
  }

  diagnostic(message: string): void {
    let additionalCloseFailure: string | undefined;
    try {
      if (!this.#epoch) this.#epoch = Date.now();
      const directory =
        typeof Zotero.getProfileDirectory === 'function'
          ? Zotero.getProfileDirectory()
          : Services.dirsvc.get('ProfD', Components.interfaces.nsIFile);
      const file = directory.clone();
      file.append(this.#fileName);
      const stream = Components.classes['@mozilla.org/network/file-output-stream;1'].createInstance(
        Components.interfaces.nsIFileOutputStream,
      );
      let converter: nsIConverterOutputStream | undefined;
      let writeFailed = false;
      try {
        stream.init(file, 0x02 | 0x08 | 0x10, 0o600, 0);
        const output = Components.classes[
          '@mozilla.org/intl/converter-output-stream;1'
        ].createInstance(Components.interfaces.nsIConverterOutputStream);
        output.init(stream, 'UTF-8');
        converter = output;
        const line = `${Date.now() - this.#epoch}ms  ${message}\n`;
        if (!output.writeString(line)) throw new Error('Incomplete diagnostic log write');
      } catch (error) {
        writeFailed = true;
        throw error;
      } finally {
        try {
          // Closing an uninitialized native converter can crash Gecko.
          if (converter) converter.close();
          else stream.close();
        } catch (error) {
          if (!writeFailed) throw error;
          additionalCloseFailure = formatDiagnosticError(error);
        }
      }
    } catch (error) {
      if (this.#writeFailureReported) return;
      this.#writeFailureReported = true;
      const cleanupContext = additionalCloseFailure
        ? `\nAdditional diagnostic close failure: ${additionalCloseFailure}`
        : '';
      this.debug(`diagnostic log write failed: ${formatDiagnosticError(error)}${cleanupContext}`);
    }
  }
}
