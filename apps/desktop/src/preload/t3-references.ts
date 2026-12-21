import { contextBridge, ipcRenderer } from 'electron';

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('memoFlowReferences', (request: unknown) =>
    ipcRenderer.invoke('memoflow:t3-references', request),
  );
}
