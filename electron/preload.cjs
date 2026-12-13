'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * Minimal, frozen desktop bridge (Phase 6).
 * Renderer receives opaque session operations only — no Node, filesystem, path, or shell.
 */
contextBridge.exposeInMainWorld(
  'ghostDesktop',
  Object.freeze({
    apiBaseUrl: (() => {
      try {
        return ipcRenderer.sendSync('auth:get-api-base-sync');
      } catch {
        // Fail closed: never invent a localhost API origin for packaged builds.
        return null;
      }
    })(),
    authSession: Object.freeze({
      store: (token) => ipcRenderer.invoke('auth-session:store', token),
      load: () => ipcRenderer.invoke('auth-session:load'),
      clear: () => ipcRenderer.invoke('auth-session:clear')
    }),
    // GP-02: the main process holds the PKCE verifier and redeems the code;
    // the renderer only starts the flow and receives the resulting session.
    startGoogleSignIn: () => ipcRenderer.invoke('auth:start-google'),
    onGoogleSignInResult: (callback) => {
      const listener = (_event, result) => {
        if (typeof callback === 'function') callback(result);
      };
      ipcRenderer.on('auth:google-result', listener);
      return () => ipcRenderer.removeListener('auth:google-result', listener);
    }
  })
);
