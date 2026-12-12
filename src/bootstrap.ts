interface BootstrapContext {
  readonly id: string;
  readonly version: string;
  readonly rootURI: string;
}

// Zotero's Bootstrap sandbox injects these named numeric lifecycle constants.
declare const APP_STARTUP: number;

interface RuntimeBootstrapContext extends BootstrapContext {
  readonly mayClaimInitialLibraryFocus: boolean;
}

interface MainWindowEvent {
  readonly window: _ZoteroTypes.MainWindow;
}

interface BootstrapController {
  init(context: RuntimeBootstrapContext): Promise<void>;
  shutdown(): void;
  addToWindow(window: _ZoteroTypes.MainWindow): void;
  syncLibrary(window: _ZoteroTypes.MainWindow): void;
  removeFromWindow(window: _ZoteroTypes.MainWindow): void;
}

var ZoteroNeo: Promise<BootstrapController> | undefined;
let activeController: BootstrapController | undefined;

const APP_START_TS = Date.now();
let LOG_EPOCH = 0;
const LOG_WRITE = 0x02;
const LOG_CREATE = 0x08;
const LOG_APPEND = 0x10;
const LOG_TRUNCATE = 0x20;

function log(message: string): void {
  Zotero.debug(`[ZoteroNeo] ${message}`);
}

function startupLogFile() {
  const directory =
    typeof Zotero.getProfileDirectory === 'function'
      ? Zotero.getProfileDirectory()
      : Services.dirsvc.get('ProfD', Components.interfaces.nsIFile);
  const file = directory.clone();
  file.append('zotero-neo-startup.log');
  return file;
}

function writeLogFile(text: string, flags: number): void {
  const stream = Components.classes['@mozilla.org/network/file-output-stream;1'].createInstance(
    Components.interfaces.nsIFileOutputStream,
  );
  stream.init(startupLogFile(), flags, 0o600, 0);
  stream.write(text, text.length);
  stream.close();
}

function resetLogFile(context: RuntimeBootstrapContext, reason: number): void {
  LOG_EPOCH = Date.now();
  try {
    writeLogFile(
      `Zotero Neo diagnostic log\nstarted=${new Date(LOG_EPOCH).toISOString()}\naddon=${context.id} version=${context.version}\nzotero=${Zotero.version || '?'}\nstartupReason=${reason} claimInitialLibraryFocus=${context.mayClaimInitialLibraryFocus}\n`,
      LOG_WRITE | LOG_CREATE | LOG_TRUNCATE,
    );
  } catch (error) {
    log(`Diagnostic log reset failed: ${String(error)}`);
  }
}

function logFile(message: string): void {
  try {
    if (!LOG_EPOCH) LOG_EPOCH = Date.now();
    const line = `${Date.now() - LOG_EPOCH}ms  ${message}\n`;
    writeLogFile(line, LOG_WRITE | LOG_CREATE | LOG_APPEND);
  } catch {
    // Diagnostics must never block Bootstrap lifecycle execution.
  }
}

async function startup(context: BootstrapContext, reason: number): Promise<void> {
  const runtimeContext: RuntimeBootstrapContext = {
    ...context,
    mayClaimInitialLibraryFocus: reason === APP_STARTUP,
  };
  const startedAt = Date.now();
  resetLogFile(runtimeContext, reason);
  log(
    `startup called reason=${reason} at ${startedAt} (app process start +${startedAt - APP_START_TS}ms)`,
  );
  logFile(
    `startup called reason=${reason} claimInitialLibraryFocus=${runtimeContext.mayClaimInitialLibraryFocus} (app process +${startedAt - APP_START_TS}ms)`,
  );

  const loader = Services.scriptloader as typeof Services.scriptloader & {
    loadSubScriptWithOptions?(
      url: string,
      options: { target: typeof globalThis; allowUnsafeURL: true },
    ): void;
  };
  const url = `${context.rootURI}content/zotero-neo.js`;
  if (loader.loadSubScriptWithOptions)
    loader.loadSubScriptWithOptions(url, { target: globalThis, allowUnsafeURL: true });
  else loader.loadSubScript(url);
  if (!ZoteroNeo) throw new Error('Zotero Neo runtime bundle did not install its controller');

  const pendingController = ZoteroNeo;
  const controller = await pendingController;
  if (ZoteroNeo !== pendingController) {
    controller.shutdown();
    return;
  }
  activeController = controller;
  const earlyInit = controller.init(runtimeContext).catch((error: unknown) => {
    log(`Early init failed: ${String(error)}`);
    logFile(`early init FAILED: ${String(error)}`);
  });
  function attachWindows(): void {
    for (const window of Zotero.getMainWindows()) {
      if (activeController !== controller) return;
      if (window.closed) continue;
      try {
        controller.addToWindow(window);
      } catch (error) {
        logFile(`window injection FAILED: ${String(error)}`);
      }
    }
  }
  attachWindows();

  await Zotero.initializationPromise;
  log(`initializationPromise resolved (startup +${Date.now() - startedAt}ms)`);
  logFile(`initializationPromise resolved (startup +${Date.now() - startedAt}ms)`);
  await earlyInit;
  if (ZoteroNeo !== pendingController) return;

  try {
    await controller.init(runtimeContext);
  } catch (error) {
    log(`Init after initialization failed: ${String(error)}`);
    logFile(`init after initialization FAILED: ${String(error)}`);
  }
  if (ZoteroNeo !== pendingController) return;
  attachWindows();
}

function onMainWindowLoad(event: MainWindowEvent): void {
  activeController?.addToWindow(event.window);
}

function onMainWindowUnload(event: MainWindowEvent): void {
  activeController?.removeFromWindow(event.window);
}

// Hooks are hints, not commands to attach or detach a window. In particular an
// unload can precede the pane's switch to its next active view.
function onLibraryViewLoad(event: MainWindowEvent): void {
  activeController?.syncLibrary(event.window);
}

function onLibraryViewUnload(event: MainWindowEvent): void {
  const owner = activeController;
  void Promise.resolve().then(() => {
    if (owner === activeController) owner?.syncLibrary(event.window);
  });
}

function shutdown(): void {
  log('Shutting down');
  const controller = activeController;
  activeController = undefined;
  ZoteroNeo = undefined;
  controller?.shutdown();
}

function install(): void {
  log('Installed');
}

function uninstall(): void {
  log('Uninstalled');
}
