'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const channels = ['phase', 'log', 'download-progress', 'install-progress', 'batch:item', 'batch:done',
  'updater', 'rvc:install', 'rvc:progress', 'patch:progress', 'patch:pending', 'cover:boost', 'rvctrain:progress', 'rvctrain:log'];

contextBridge.exposeInMainWorld('api', {
  state: () => ipcRenderer.invoke('state'),
  boot: () => ipcRenderer.invoke('boot'),
  voices: () => ipcRenderer.invoke('voices'),
  refs: () => ipcRenderer.invoke('refs'),
  importRef: () => ipcRenderer.invoke('import-ref'),
  deleteRef: (payload) => ipcRenderer.invoke('refs:delete', payload),
  tidyRefs: () => ipcRenderer.invoke('refs:tidy'),
  updateRefText: (payload) => ipcRenderer.invoke('update-ref-text', payload),
  selectVoice: (payload) => ipcRenderer.invoke('select-voice', payload),
  tts: (payload) => ipcRenderer.invoke('tts', payload),
  batchRun: (payload) => ipcRenderer.invoke('batch-run', payload),
  batchCancel: () => ipcRenderer.invoke('batch-cancel'),
  batchExport: (payload) => ipcRenderer.invoke('batch-export', payload),
  readAudio: (payload) => ipcRenderer.invoke('read-audio', payload),
  trimRef: (payload) => ipcRenderer.invoke('trim-ref', payload),
  pickTrainDir: () => ipcRenderer.invoke('train:list-audio'),
  pickAudio: () => ipcRenderer.invoke('pick-audio'),
  rvcInfo: () => ipcRenderer.invoke('rvc:info'),
  pitchHint: (payload) => ipcRenderer.invoke('pitch-hint', payload),
  rvcPrune: () => ipcRenderer.invoke('rvc:prune'),
  rvcDelete: (payload) => ipcRenderer.invoke('rvc:delete', payload),
  rvcConvert: (payload) => ipcRenderer.invoke('rvc:convert', payload),
  rvcCancel: () => ipcRenderer.invoke('rvc:cancel'),
  rvcInstall: (payload) => ipcRenderer.invoke('rvc:install', payload),
  rvcImport: (payload) => ipcRenderer.invoke('rvc:import', payload),
  configGet: () => ipcRenderer.invoke('config:get'),
  configSet: (patch) => ipcRenderer.invoke('config:set', patch),
  patchCheck: () => ipcRenderer.invoke('patch:check'),
  patchApply: (info) => ipcRenderer.invoke('patch:apply', info),
  patchRestart: () => ipcRenderer.invoke('patch:restart'),
  updaterState: () => ipcRenderer.invoke('updater:state'),
  updaterCheck: () => ipcRenderer.invoke('updater:check'),
  updaterInstall: () => ipcRenderer.invoke('updater:install'),
  pickPayload: () => ipcRenderer.invoke('pick-payload'),
  downloadModels: () => ipcRenderer.invoke('download-models'),
  openFolder: () => ipcRenderer.invoke('open-folder'),
  openLogs: () => ipcRenderer.invoke('open-logs'),

  openOutput: () => ipcRenderer.invoke('open-output'),
  openCoverOutput: () => ipcRenderer.invoke('open-cover-output'),
  openCoverLog: () => ipcRenderer.invoke('open-cover-log'),
  coverOutputs: () => ipcRenderer.invoke('cover-outputs'),
  coverDelete: (payload) => ipcRenderer.invoke('cover-delete', payload),
  coverHistory: () => ipcRenderer.invoke('cover-history'),
  coverBoost: (opts) => ipcRenderer.invoke('cover-boost', opts),
  rvcTrainSupport: () => ipcRenderer.invoke('rvctrain:support'),
  rvcTrainStart: (opts) => ipcRenderer.invoke('rvctrain:start', opts),
  rvcTrainCancel: () => ipcRenderer.invoke('rvctrain:cancel'),
  rvcTrainList: () => ipcRenderer.invoke('rvctrain:list'),
  rvcTrainPreview: (opts) => ipcRenderer.invoke('rvctrain:preview', opts),
  openDir: (payload) => ipcRenderer.invoke('open-dir', payload),
  on: (channel, cb) => {
    if (!channels.includes(channel)) return () => {};
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  }
});
